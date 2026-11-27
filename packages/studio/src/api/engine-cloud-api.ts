/**
 * 引擎云 API(付费,开源改造 Phase 1 · 服务端)。
 *
 * 与 @skoob/engine-contracts/src/remote/* 的 Remote adapter 一一对应:
 *   POST /api/v1/tianwang/retrieve            ← RemoteTianwangClient.createRetriever
 *   POST /api/v1/tianwang/novel-skill/query   ← queryNovelSkill
 *   GET  /api/v1/tianwang/novel-skill/list    ← listNovelSkills
 *   POST /api/v1/tianwang/graph-rag           ← queryGraphRag
 *   POST /api/v1/tianyan/pipeline/initial     ← TianyanPipelinePort.runInitialPipeline
 *   POST /api/v1/tianyan/pipeline/plan-cycle  ← planCycle
 *   POST /api/v1/tianyan/graph/enhance        ← enhanceGraph
 *   GET  /api/v1/tianmo/hotboard/boards       ← TianmoHotboardPort.listBoards
 *   POST /api/v1/tianmo/hotboard/search       ← search
 *
 * 错误包络:{ error: { code, message } }(与 remote/http.ts 的解析一致)。
 * 计量:每个请求经 meter(apiKey, method, path) 上报,后续接 sub2api 计费。
 */
import { Hono } from "hono";
import { GeneralAgentError } from "@skoob/core/db";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type {
  HotboardCategoryId,
  TianmoHotboardPort,
  TianwangClient,
  TianyanPipelinePort,
} from "@skoob/engine-contracts";

const HOTBOARD_CATEGORY_IDS: ReadonlyArray<HotboardCategoryId> = ["china", "entertainment", "tech", "finance", "world"];

export interface EngineCloudApiOptions {
  /** 允许的 Bearer API Key(计费主体标识)。 */
  readonly apiKeys: ReadonlyArray<string>;
  readonly tianwang: TianwangClient;
  readonly tianyan?: TianyanPipelinePort;
  readonly tianmo?: TianmoHotboardPort;
  /** 用量上报(接 sub2api 计费;失败不阻塞请求)。 */
  readonly meter?: (event: { readonly apiKeyId: string; readonly method: string; readonly path: string }) => void;
}

interface CloudApiBody {
  readonly [key: string]: unknown;
}

export function createEngineCloudApi(options: EngineCloudApiOptions): Hono {
  const app = new Hono();
  const keys = new Set(options.apiKeys);

  app.use("*", async (c, next) => {
    const authorization = c.req.header("authorization") ?? "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    if (!token || !keys.has(token)) {
      return c.json({ error: { code: "UNAUTHORIZED", message: "Invalid or missing engine API key." } }, 401);
    }
    await options.meter?.({ apiKeyId: maskKey(token), method: c.req.method, path: new URL(c.req.url).pathname });
    await next();
  });

  app.onError((error, c) => {
    if (error instanceof GeneralAgentError) return c.json({ error: { code: error.code, message: error.message } }, error.httpStatus as ContentfulStatusCode);
    const message = error instanceof Error ? error.message : String(error);
    const status = message.includes("requires SKOOB_NEO4J") ? 503 : 500;
    return c.json({ error: { code: "ENGINE_INTERNAL_ERROR", message } }, status);
  });

  // ── 天王 ──────────────────────────────────────────────
  app.post("/api/v1/tianwang/retrieve", async (c) => {
    const body = await readJson(c);
    const input = readRecord(body, ["query", "task", "maxEvidence"]);
    const bookRef = typeof body.bookRef === "string" ? body.bookRef : "";
    if (!bookRef) throw new Error("bookRef is required.");
    if (typeof input.query !== "string" || !input.query.trim()) throw new Error("query is required.");
    const retriever = await options.tianwang.createRetriever(bookRef);
    const result = await retriever.retrieve({
      query: input.query,
      task: typeof input.task === "string" ? input.task : "",
      maxEvidence: clampInt(input.maxEvidence, 1, 20, 5),
    });
    return c.json(result);
  });

  app.post("/api/v1/tianwang/novel-skill/query", async (c) => {
    const body = await readJson(c);
    const result = await options.tianwang.queryNovelSkill({
      skillId: requiredString(body.skillId, "skillId"),
      query: requiredString(body.query, "query"),
      limit: clampInt(body.limit, 1, 20, 5),
    });
    return c.json({ result });
  });

  app.get("/api/v1/tianwang/novel-skill/list", async (c) =>
    c.json({ skills: await options.tianwang.listNovelSkills() }));

  app.post("/api/v1/tianwang/graph-rag", async (c) => {
    const body = await readJson(c);
    const hits = await options.tianwang.queryGraphRag({
      ...(typeof body.bookId === "string" && body.bookId.trim() ? { bookId: body.bookId } : {}),
      question: requiredString(body.question, "question"),
      ...(body.topK === undefined ? {} : { topK: clampInt(body.topK, 1, 20, 6) }),
    });
    return c.json({ hits });
  });

  // ── 天衍 ──────────────────────────────────────────────
  app.post("/api/v1/tianyan/pipeline/initial", async (c) => {
    const pipeline = requireTianyan();
    const body = await readJson(c);
    const result = await pipeline.runInitialPipeline({
      seedText: requiredString(body.seedText, "seedText"),
      requirement: requiredString(body.requirement, "requirement"),
    });
    return c.json(result);
  });

  app.post("/api/v1/tianyan/pipeline/plan-cycle", async (c) => {
    const pipeline = requireTianyan();
    const body = await readJson(c);
    const result = await pipeline.planCycle({
      simDir: requiredString(body.simDir, "simDir"),
      outlineContext: requiredString(body.outlineContext, "outlineContext"),
      activeChapterNum: clampInt(body.activeChapterNum, 1, Number.MAX_SAFE_INTEGER, 1),
      ...(body.targetChapters === undefined ? {} : { targetChapters: clampInt(body.targetChapters, 1, Number.MAX_SAFE_INTEGER, 1) }),
      ...(typeof body.reviewFeedback === "string" && body.reviewFeedback ? { reviewFeedback: body.reviewFeedback } : {}),
    });
    return c.json(result);
  });

  app.post("/api/v1/tianyan/graph/enhance", async (c) => {
    const pipeline = requireTianyan();
    const body = await readJson(c);
    await pipeline.enhanceGraph({
      graphId: requiredString(body.graphId, "graphId"),
      text: requiredString(body.text, "text"),
    });
    return c.json({ ok: true });
  });

  // ── 天魔 ──────────────────────────────────────────────
  app.get("/api/v1/tianmo/hotboard/boards", async (c) => {
    const tianmo = requireTianmo();
    const raw = c.req.query("category");
    const categoryId = HOTBOARD_CATEGORY_IDS.find((id) => id === raw);
    if (raw && !categoryId) throw new Error(`unknown hotboard category: ${raw}`);
    const boards = await tianmo.listBoards(categoryId ? { categoryId } : undefined);
    return c.json({ boards });
  });

  app.post("/api/v1/tianmo/hotboard/search", async (c) => {
    const tianmo = requireTianmo();
    const body = await readJson(c);
    const keywords = Array.isArray(body.keywords) ? body.keywords.filter((k): k is string => typeof k === "string") : [];
    if (keywords.length === 0) throw new Error("keywords is required.");
    return c.json(await tianmo.search(keywords));
  });

  return app;

  function requireTianyan(): TianyanPipelinePort {
    if (!options.tianyan) throw new Error("Tianyan engine is not available on this deployment.");
    return options.tianyan;
  }

  function requireTianmo(): TianmoHotboardPort {
    if (!options.tianmo) throw new Error("Tianmo hotboard is not available on this deployment.");
    return options.tianmo;
  }
}

async function readJson(c: { req: { raw: Request } }): Promise<CloudApiBody> {
  try {
    const value = await c.req.raw.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("body must be a JSON object");
    return value as CloudApiBody;
  } catch {
    throw new Error("invalid JSON body");
  }
}

function readRecord(body: CloudApiBody, keys: ReadonlyArray<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) out[key] = body[key];
  return out;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required.`);
  return value;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(Math.max(parsed, min), max);
}

function maskKey(key: string): string {
  return key.length <= 8 ? "***" : `${key.slice(0, 4)}***${key.slice(-4)}`;
}
