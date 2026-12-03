import { platformOwnerId } from "./platform-identity.js";
import { executionModelRequest } from "./execution-model.js";
import { readPromptLibrary, updatePromptLibrary, PromptTemplateSchema, needsRoomGate, bookWriters } from "@skoob/core";
import { validatePromptLibrary } from "./prompt-library-routes.js";
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import { TianmoServiceCheckpointSchema, HotboardService, getHotboardSource, isHotboardCategoryId, splitKeywords, matchHotboardItems, normalizeHotboardTitle, HOTBOARD_CATEGORIES, HOTBOARD_SOURCES, type HotboardItem, type HotboardTopicOccurrence } from "@skoob/tianmo";
import { latestHotboardSnapshots, DeconstructionBusyError, type HotboardSnapshotRow } from "@skoob/core/db";
import { streamSSE } from "hono/streaming";
import {
  ArtifactStore,
  NovelTemplateStageSchema,
  TianwangLicenseSchema,
  SimulationSeedSchema,
  TianmoScheduleConfigSchema,
  TianyanEntityReviewSchema,
  WorkflowHarness,
  WorkflowVersionConflictError,
  assertSafeBookId,
  approveSimulationSeed,
  projectWorkflow,
  validateTianyanEntityReview,
  type AgentContext,
  type CreationLoopStartInput,
  type PersistedWorkflowEvent,
  type SimulationSeed,
  type TianwangFetch,
  type TianwangHostResolver,
  type TianwangSourceProvider,
  DECONSTRUCTION_MASTERS,
  DECONSTRUCTION_GATES,
  DECONSTRUCTION_STAGE_IDS,
} from "@skoob/core";
import {
  saveSeedReview, readSeedReview, listSeedReviews, readApprovedSeed,
  listTianmoSchedules, listTianmoRuns, listLatestSuccessfulTianmoRuns,
  listTianmoRunEvents, tianmoRunEventCursor, canReadWorkflow, bookOwnerId,
  listActiveBrainstormCards, getBrainstormCard, recordBrainstormEvents,
  recordFunnelEvents, funnelSummary, type FunnelEventInput,
  registerAsset, putAssetContent, deleteCapability, getAsset,
  getCachedAssets, getCachedContent, invalidateAssetCache, queryStrict,
  requirePool, workbenchCursor,
} from "@skoob/core/db";
import { sharedWorkbenchEventHub } from "./workbench-event-hub.js";
import { identityOf, isAdminRequest, featureAllowedForRequest, runAsUser } from "./auth-context.js";
import { platformSampleGate } from "./asset-gate.js";
import { safeFileName, zipDownload } from "./download-zip.js";
import { deconstructionExportFiles } from "./deconstruction-export.js";
import { DECONSTRUCTION_OWNER_SQL, deconstructionMutationGate } from "./deconstruction-access.js";
import { registerDeconstructionOriginalRoute } from "./deconstruction-original.js";
import { registerDeconstructionPublicationRoutes } from "./deconstruction-publication.js";
import { registerPredefinedBountyRoutes } from "./predefined-book-bounty.js";
import { registerDeconstructionRecordRoutes } from "./deconstruction-records.js";
import { registerDeconstructionTemplateMatchRoute } from "./deconstruction-template-match.js";
import { invalidatePromptTemplateCache } from "./tianmo-brainstorm.js";
import { getTianmoSettings, isNativeSearchProvider, normalizeNativeSearchProvider, setTianmoSetting } from "./tianmo-settings.js";
import type { StudioTianmoRuntime } from "./tianmo-runtime.js";
import type { StudioHotboardRuntime } from "./hotboard-runtime.js";
import { applyTianmoSeedToBook, buildTianmoStoryBrief } from "./tianmo-seed-application.js";
import { runDailyBrainstormBatch } from "./tianmo-brainstorm.js";
import {
  TianwangKnowledgeGraphUnavailableError,
  DeconstructionAlreadyReadyError,
  DeconstructionExecutingError,
  type StudioTianwangRuntime,
  type StudioWorkflowKind,
} from "./tianwang-runtime.js";
import { registerTianwangSourceRoutes } from "./tianwang-source-routes.js";
import { brainstormImageResponse, brainstormPreviewUrl } from "./brainstorm-image.js";

interface EngineRouteOptions {
  readonly projectRoot: string;
  readonly now?: () => string;
  readonly idFactory?: () => string;
  readonly scheduleBackground?: (task: Promise<void>) => void;
  readonly tianmoRuntime?: StudioTianmoRuntime;
  readonly hotboardRuntime?: StudioHotboardRuntime;
  readonly tianwangRuntime?: StudioTianwangRuntime;
  readonly tianwangSourceProvider?: TianwangSourceProvider;
  readonly tianwangSourceFetch?: TianwangFetch;
  readonly tianwangResolveHost?: TianwangHostResolver;
}

const VERSIONED_PROMPT_RESOURCE_SUBTYPES = new Set(["creative_style", "production_media_preset"]);
const VERSIONED_PROMPT_EDITOR_MESSAGE = "此资源使用固定版本定义，请通过风格库或制作提示词预设库编辑；普通提示词模板编辑器不处理此格式。";

async function legacyPromptAsset(slug: string): Promise<{ id: string; subtype: string } | undefined> {
  // Generic AssetRecord does not project subtype; read the actual resource format before writing.
  const [asset] = await queryStrict<{ id: string; subtype: string }>(
    "SELECT id::text AS id, subtype FROM asset WHERE type = 'prompt_template' AND slug = $1 LIMIT 1",
    [slug],
  );
  if (VERSIONED_PROMPT_RESOURCE_SUBTYPES.has(asset?.subtype ?? "")) throw badRequest(VERSIONED_PROMPT_EDITOR_MESSAGE);
  return asset;
}

export function createEngineRoutes(options: EngineRouteOptions): Hono {
  const app = new Hono();
  /** 拆书活动流的共享 LISTEN 连接，首个订阅者到达时才建立。 */
  app.use("/api/v1/deconstructions/:slug/*", deconstructionMutationGate);
  for (const path of [
    "/api/v1/deconstructions/:slug/resume", "/api/v1/deconstructions/:slug/repair-chapters", "/api/v1/deconstructions/:slug/realm-ladder",
    "/api/v1/tianwang/sources/:sourceId/deconstructions", "/api/v1/books/:bookId/deconstructions",
    "/api/v1/books/:bookId/creation-loops", "/api/v1/creation-loops/:workflowId/resume",
    "/api/v1/creation-loops/:workflowId/review",
  ]) app.use(path, executionModelRequest);
  registerDeconstructionOriginalRoute(app);
  registerDeconstructionPublicationRoutes(app);
  registerPredefinedBountyRoutes(app, options.tianwangRuntime);
  registerDeconstructionRecordRoutes(app);
  registerDeconstructionTemplateMatchRoute(app);
  const now = options.now ?? (() => new Date().toISOString());
  // 热榜服务与 server 同生命周期:优先复用 hotboardRuntime 的实例(与热榜页/采集管线共享
  // TTL 缓存),无运行时(测试)时自建。
  const hotboard = options.hotboardRuntime?.service ?? new HotboardService();

  app.onError((error, c) => {
    const status = error instanceof EngineRouteError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: { code: error instanceof EngineRouteError ? error.code : "ENGINE_INTERNAL_ERROR", message } }, status);
  });

  registerTianwangSourceRoutes(app, {
    projectRoot: options.projectRoot,
    ...(options.tianwangSourceProvider ? { provider: options.tianwangSourceProvider } : {}),
    ...(options.tianwangSourceFetch ? { fetch: options.tianwangSourceFetch } : {}),
    ...(options.tianwangResolveHost ? { resolveHost: options.tianwangResolveHost } : {}),
    errors: { badRequest, notFound, forbidden, conflict, runtime: runtimeError },
  });

  app.post("/api/v1/tianwang/sources/:sourceId/deconstructions", async (c) => {
    if (!(await featureAllowedForRequest(c, "deconstruct.run"))) {
      return c.json({ error: { code: "MEMBERSHIP_REQUIRED", message: "拆书需要相应权益：当前账号未包含「发起拆书」，请升级套餐后使用。" } }, 403);
    }
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const body = await readJsonRecord(c.req.raw);
    const license = TianwangLicenseSchema.safeParse(body.license);
    if (!license.success) throw badRequest("license must be owned, licensed or public-domain.");
    const stages = readStringArray(body.stages, "stages").map((stage) => {
      const parsed = NovelTemplateStageSchema.safeParse(stage);
      if (!parsed.success) throw badRequest(`Unsupported Tianwang stage: ${stage}.`);
      return parsed.data;
    });
    try {
      // 七师流水线：立即返回，实际拆解在后台跑。进度按 slug 查 book_catalog，
      // 不再有 workflow 快照可返回。
      const started = await runtime.startSourceDeconstruction({
        workflowId: workflowIdentifier(body.workflowId, `deconstruct-${randomUUID()}`),
        sourceId: c.req.param("sourceId"),
        license: license.data,
        version: requiredString(body.version, "version"),
        genres: readStringArray(body.genres, "genres"),
        stages,
        ...(typeof body.thinking === "boolean" ? { thinking: body.thinking } : {}),
        // 只拆前 N 章（验证用）。不传就拆全本。
        ...(typeof body.chapterLimit === "number" && body.chapterLimit > 0
          ? { chapterLimit: Math.floor(body.chapterLimit) }
          : {}),
      });
      return c.json({ deconstruction: started }, 202);
    } catch (error) {
      throw runtimeError(error);
    }
  });

  app.get("/api/v1/tianmo/sources", async (c) => {
    const configuredSources = await options.tianmoRuntime?.listSourceConfigs() ?? [];
    const schedules = await listTianmoSchedules();
    const latestHealth = new Map<string, unknown>();
    for (const run of await listTianmoRuns({ limit: 100 })) {
      const parsed = TianmoServiceCheckpointSchema.safeParse(run.checkpoint);
      for (const health of parsed.success ? parsed.data.snapshot?.sourceHealth ?? [] : []) {
        if (!latestHealth.has(health.sourceId)) latestHealth.set(health.sourceId, health);
      }
    }
    const sourceIds = [...new Set([
      ...schedules.flatMap((schedule) => schedule.sourceIds),
      ...configuredSources.map((source) => source.id),
    ])].sort();
    const subscriptions = (await options.hotboardRuntime?.listSubscriptionViews()) ?? [];
    return c.json({
      sources: sourceIds.map((id) => ({
        id,
        // hotboard 候选回填平台名,让配置页与热榜页共用同一份注册表命名。
        candidates: (configuredSources.find((source) => source.id === id)?.candidates ?? []).map(enrichCandidateName),
        health: latestHealth.get(id) ?? null,
      })),
      // 热榜订阅块:平台清单/开关在 DB(单一配置源),配置页据此渲染管理面板。
      hotboard: {
        total: subscriptions.length,
        enabledCount: subscriptions.filter((entry) => entry.enabled).length,
        channels: subscriptions.map((entry) => ({
          id: entry.boardId,
          name: entry.name,
          category: entry.category,
          enabled: entry.enabled,
          ...(entry.home ? { home: entry.home } : {}),
        })),
      },
    });
  });

  app.get("/api/v1/tianmo/schedules", async (c) => {
    const persisted = new Map((await listTianmoSchedules()).map((schedule) => [schedule.id, schedule]));
    const configured = await options.tianmoRuntime?.listScheduleConfigs() ?? [];
    return c.json({
      schedules: configured.length > 0
        ? configured.map((schedule) => ({ ...schedule, ...persisted.get(schedule.id) }))
        : [...persisted.values()],
    });
  });

  app.put("/api/v1/tianmo/schedules/:scheduleId", async (c) => {
    await requireAdmin(c);
    if (!options.tianmoRuntime?.enabled) throw conflict("Tianmo production runtime is disabled.");
    const body = await readJsonRecord(c.req.raw);
    const parsed = TianmoScheduleConfigSchema.safeParse({ ...body, id: c.req.param("scheduleId") });
    if (!parsed.success) throw badRequest(parsed.error.issues.map((issue) => issue.message).join("; "));
    try {
      return c.json({ schedule: await options.tianmoRuntime.updateSchedule(parsed.data) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/not configured/u.test(message)) throw notFound(message);
      throw badRequest(message);
    }
  });

  app.post("/api/v1/tianmo/scans", async (c) => {
    await requireAdmin(c);
    if (!options.tianmoRuntime?.enabled) throw conflict("Tianmo production runtime is disabled.");
    const body = await readJsonRecord(c.req.raw);
    const scheduleId = requiredString(body.scheduleId, "scheduleId");
    let run;
    try {
      run = await options.tianmoRuntime.enqueueImmediateScan(scheduleId);
    } catch (error) {
      throw notFound(error instanceof Error ? error.message : String(error));
    }
    (options.scheduleBackground ?? defaultBackground)(options.tianmoRuntime.tick());
    return c.json({ runId: run.id, status: run.status }, 202);
  });

  app.get("/api/v1/tianmo/runs", async (c) => {
    const limit = positiveInteger(c.req.query("limit") ?? "50", "limit", 100);
    const scheduleId = c.req.query("scheduleId");
    const status = c.req.query("status");
    if (status && !["queued", "running", "succeeded", "failed", "cancelled"].includes(status)) throw badRequest("Invalid Tianmo run status.");
    return c.json({
      cursor: await tianmoRunEventCursor(),
      runs: await listTianmoRuns({
        ...(scheduleId ? { scheduleId } : {}),
        ...(status ? { status: status as "queued" | "running" | "succeeded" | "failed" | "cancelled" } : {}),
        limit,
      }),
    });
  });

  app.get("/api/v1/tianmo/runs/events", async (c) => {
    const after = eventCursor(c.req.query("after"), c.req.header("last-event-id"));
    const readEvents = (cursor: number) => listTianmoRunEvents({ after: cursor, limit: 1_000 });
    const initial = await readEvents(after);
    if (!(c.req.header("accept") ?? "").includes("text/event-stream")) return c.json({ events: initial });
    return streamSSE(c, async (stream) => {
      let cursor = after;
      const write = async (events: Awaited<ReturnType<typeof readEvents>>) => {
        for (const event of events) {
          await stream.writeSSE({ id: String(event.sequence), event: "tianmo.run", data: JSON.stringify(event) });
          cursor = event.sequence;
        }
      };
      await write(initial);
      while (!stream.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        await write(await readEvents(cursor));
      }
    });
  });

  app.get("/api/v1/tianmo/trends", async (c) => {
    const trends = (await listTianmoRuns({ limit: 30 })).flatMap((run) => {
        const parsed = TianmoServiceCheckpointSchema.safeParse(run.checkpoint);
        // 只展示成功 run 的信号簇:失败 run 的簇点了也生成不了,
        // 且会误导用户(去重逻辑会返回 existing failed run)。
        return parsed.success && parsed.data.snapshot && run.status === "succeeded" ? [{
          runId: run.id,
          runStatus: run.status,
          ...(run.error ? { runError: run.error } : {}),
          snapshot: parsed.data.snapshot,
          clusters: parsed.data.clusters,
      }] : [];
    });
    return c.json({ trends });
  });

  app.get("/api/v1/tianmo/hotboard/boards", async (c) => {
    const category = c.req.query("category");
    if (category !== undefined && !isHotboardCategoryId(category)) throw badRequest(`Unknown hotboard category: ${category}.`);
    // 读 PG 快照直出（封榜循环每 2 小时落一次），不再实时现拉平台——
    // "每次进页面都在加载"的根因就是这里走了实时采集。
    const enabledIds = await options.hotboardRuntime?.enabledBoardIds();
    const enabledSet = new Set(enabledIds ?? []);
    const boardIds = HOTBOARD_SOURCES.filter(source => (!category || source.category === category) && enabledSet.has(source.id)).map(source => source.id);
    const snapshots = await latestHotboardSnapshots({ boardIds });
    // 分类清单随注册表直出（网文 fiction 恒第一，主打频道）。
    const categories = HOTBOARD_CATEGORIES.map((entry) => ({
      id: entry.id,
      name: entry.name,
      boardIds: HOTBOARD_SOURCES.filter((source) => source.category === entry.id).map((source) => source.id),
    }));
    const boards = snapshots
      .filter((snapshot) => {
        const source = getHotboardSource(snapshot.boardId);
        return source
          && (!category || source.category === category)
          && enabledSet.has(snapshot.boardId);
      })
      .map((snapshot) => {
        const source = getHotboardSource(snapshot.boardId)!;
        return {
          id: snapshot.boardId,
          name: source.name,
          category: source.category,
          domain: source.domain,
          status: "success" as const,
          updatedAt: Date.parse(snapshot.capturedAt as string),
          items: snapshot.items,
          home: source.home,
        };
      });
    return c.json({ categories, boards });
  });

  app.get("/api/v1/tianmo/hotboard/boards/:boardId", async (c) => {
    const boardId = c.req.param("boardId");
    if (!getHotboardSource(boardId)) throw notFound(`Hotboard ${boardId} not found.`);
    const source = getHotboardSource(boardId)!;
    const snapshots = await latestHotboardSnapshots({ boardIds: [boardId] });
    const snapshot = snapshots.find((entry) => entry.boardId === boardId);
    return c.json({
      board: {
        id: boardId,
        name: source.name,
        category: source.category,
        domain: source.domain,
        status: "success" as const,
        updatedAt: snapshot ? Date.parse(snapshot.capturedAt as string) : Date.now(),
        items: snapshot?.items ?? [],
        home: source.home,
      },
    });
  });

  app.get("/api/v1/tianmo/hotboard/search", async (c) => {
    const keyword = requiredString(c.req.query("keyword"), "keyword");
    const keywords = splitKeywords(keyword).filter((value) => normalizeHotboardTitle(value).length > 0);
    if (keywords.length === 0) throw badRequest("keyword is required.");
    const limit = positiveInteger(c.req.query("limit") ?? "100", "limit", 300);
    const enabledIds = await options.hotboardRuntime?.enabledBoardIds();
    const snapshots = await latestHotboardSnapshots();
    const boards = snapshots.flatMap((snapshot) => {
      const source = getHotboardSource(snapshot.boardId);
      if (!source || (enabledIds && !enabledIds.includes(snapshot.boardId)) || snapshot.status === "failed") return [];
      return [{ boardId: snapshot.boardId, boardName: source.name, category: source.category,
        items: snapshot.items as unknown as ReadonlyArray<HotboardItem> }];
    });
    return c.json({ keywords, matches: matchHotboardItems(keywords, boards).slice(0, limit) });
  });

  /* ── 天魔脑洞卡：公开读 + 匿名埋点 + admin 批跑 ── */

  // 创作首页：新生成优先、热度其次；全部历史卡通过游标连续加载。
  app.get("/api/v1/tianmo/brainstorm/cards", async (c) => {
    try {
      const limit = positiveInteger(c.req.query("limit") ?? "30", "limit", 100);
      const after = c.req.query("after");
      const rows = await listActiveBrainstormCards(limit + 1, { includeHistory: true, summary: c.req.query("summary") === "1", ...(after ? { after } : {}) });
      const cards = rows.slice(0, limit).map(card => ({ ...card, imageUrl: brainstormPreviewUrl(card.imageUrl) }));
      return c.json({ cards, nextCursor: rows.length > limit ? cards.at(-1)!.id : null });
    } catch (error) {
      throw hotboardUnavailable(error);
    }
  });

  app.get("/api/v1/tianmo/brainstorm/cards/:cardId", async (c) => {
    const id = c.req.param("cardId");
    if (!/^bs-[A-Za-z0-9_-]+$/u.test(id)) throw notFound("Brainstorm card not found.");
    const card = await getBrainstormCard(id);
    if (!card) throw notFound("Brainstorm card not found.");
    return c.json({ card: { ...card, imageUrl: brainstormPreviewUrl(card.imageUrl) } });
  });

  // 脑洞卡配图（匿名可看：卡流是板块顶部的公开展示内容，图跟着卡走）。
  // 不放开 /project/files 前缀——那是书内生成物，按人隔离的；这里只认我们
  // 生成的卡图文件名（bs- 前缀、无路径分隔符），防穿越也防越权。
  app.get("/api/v1/tianmo/brainstorm/cards/:cardId/image", async (c) => {
    const cardId = c.req.param("cardId");
    if (!/^bs-[A-Za-z0-9_-]+$/u.test(cardId)) throw notFound(`No image for ${cardId}.`);
    const version = c.req.query("v");
    if (version?.startsWith("cover-")) {
      const { queryStrict, readCoverObject } = await import("@skoob/core/db");
      const url = `/api/v1/tianmo/brainstorm/cards/${cardId}/image?v=${version}`;
      const rows = await queryStrict<{ image_key: string }>(
        `SELECT j.response->'job'->>'imageKey' AS image_key FROM studio_agent_jobs j
         JOIN tianmo_brainstorm_card c ON c.slug=$1 AND c.image_url=$3 AND c.status <> 'expired'
         WHERE j.slug=$2 AND j.response->>'kind'='cover' AND j.response->>'scope'='platform'
         AND j.response->'job'->>'status'='completed'`, [cardId, version, url]);
      const image = rows[0]?.image_key ? await readCoverObject(rows[0].image_key) : null;
      if (!image) throw notFound(`No image for ${cardId}.`);
      return brainstormImageResponse(c.req.raw, options.projectRoot, image.body, true);
    }
    const { readFileBinary } = await import("@skoob/core");
    for (const ext of ["png", "jpg"]) {
      try {
        const content = await readFileBinary(join(options.projectRoot, "covers", "brainstorm", `${cardId}.${ext}`));
        // Legacy files can be overwritten. Only a matching content version is immutable.
        const hash = createHash("sha256").update(content).digest("hex");
        return await brainstormImageResponse(c.req.raw, options.projectRoot, content, version === `sync-${hash}`);
      } catch {
        // 换下一个扩展名；都没有则走 notFound
      }
    }
    throw notFound(`No image for ${cardId}.`);
  });

  // 匿名埋点（曝光/感兴趣）：只插分析事件 + 计数，无任何用户数据返回。
  app.post("/api/v1/tianmo/brainstorm/events", async (c) => {
    const body = await readJsonRecord(c.req.raw);
    const events = Array.isArray(body.events) ? body.events : [];
    const clean = events
      .map((event) => event as { cardId?: unknown; type?: unknown })
      .filter((event) => typeof event.cardId === "string" && event.cardId.trim()
        && (event.type === "impression" || event.type === "click"))
      .map((event) => ({ cardId: event.cardId as string, type: event.type as "impression" | "click" }));
    if (clean.length === 0) return c.json({ ok: true, recorded: 0 });
    const visitorId = c.req.header("x-visitor-id") ?? null;
    const { userId } = await identityOf(c);
    try {
      await recordBrainstormEvents(clean.map((event) => ({
        ...event,
        visitorId,
        userId,
      })));
      return c.json({ ok: true, recorded: clean.length });
    } catch (error) {
      // 埋点失败不阻塞页面。
      console.warn("[brainstorm] event record failed:", error instanceof Error ? error.message : String(error));
      return c.json({ ok: true, recorded: 0 });
    }
  });

  // 手动触发当日批任务（admin）：补数/重跑用。
  /* ── 脑洞生成策略管理（统一资产体系：asset type='strategy'，后台管理平台的数据面）── */

  // 全量策略（含停用=private），管理列表用。
  app.get("/api/v1/tianmo/brainstorm/strategies", async (c) => {
    await requireAdmin(c);
    const assets = await getCachedAssets({ type: "strategy", subtype: "brainstorm" });
    const strategies = [];
    for (const asset of assets) {
      const raw = await getCachedContent(asset.id, "strategy.json").catch(() => null);
      let fields: Record<string, string> = {};
      try { fields = raw ? JSON.parse(raw) as Record<string, string> : {}; } catch { /* 损坏跳过字段 */ }
      strategies.push({
        id: asset.slug,
        assetId: asset.id,
        label: asset.title,
        focus: fields.focus ?? "",
        hook: fields.hook ?? "",
        synopsisStyle: fields.synopsisStyle ?? "",
        applicability: fields.applicability ?? "",
        counterexamples: fields.counterexamples ?? "",
        synopsisRecipe: fields.synopsisRecipe ?? "",
        rubricNotes: fields.rubricNotes ?? "",
        coverStyleId: fields.coverStyleId ?? "",
        artStyle: fields.artStyle ?? "",
        imagePrompt: fields.imagePrompt ?? "",
        enabled: asset.visibility === "public" && asset.reviewStatus === "approved",
      });
    }
    return c.json({ strategies, total: strategies.length });
  });

  // 新增/整体更新一个策略（id 主键：存在即替换）。缓存重载后立即生效。
  app.put("/api/v1/tianmo/brainstorm/strategies/:id", async (c) => {
    await requireAdmin(c);
    const id = (c.req.param("id") ?? "").trim();
    const body = await readJsonRecord(c.req.raw);
    const str = (key: string, fallback = ""): string => {
      const value = body[key];
      return typeof value === "string" ? value.trim() : fallback;
    };
    const label = str("label");
    if (!id || !label) throw badRequest("id 与 label 必填。");
    const enabled = body.enabled !== false;
    const registered = await registerAsset({
      type: "strategy",
      slug: id,
      title: label,
      subtype: "brainstorm",
      source: "user",
      visibility: enabled ? "public" : "private",
      reviewStatus: "approved",
      summary: "脑洞生成策略",
    });
    if (!registered) throw badRequest("策略登记失败。");
    let previous: Record<string,string> = {};
    const previousRaw = await getCachedContent(registered.id,"strategy.json").catch(()=>null);
    try { previous = previousRaw ? JSON.parse(previousRaw) as Record<string,string> : {}; } catch { /* An invalid previous asset has no reusable fields. */ }
    await putAssetContent(registered.id, "strategy.json", JSON.stringify({
      focus: str("focus"),
      hook: str("hook"),
      synopsisStyle: str("synopsisStyle"),
      applicability: str("applicability",previous.applicability ?? ""),
      counterexamples: str("counterexamples",previous.counterexamples ?? ""),
      synopsisRecipe: str("synopsisRecipe",previous.synopsisRecipe ?? ""),
      rubricNotes: str("rubricNotes",previous.rubricNotes ?? ""),
      coverStyleId: str("coverStyleId"),
      artStyle: str("artStyle"),
      imagePrompt: str("imagePrompt"),
    }));
    invalidateAssetCache();
    return c.json({ ok: true, id });
  });

  app.delete("/api/v1/tianmo/brainstorm/strategies/:id", async (c) => {
    await requireAdmin(c);
    const slug = c.req.param("id");
    const asset = await getAsset("strategy", slug).catch(() => null);
    if (!asset) throw notFound(`Strategy ${slug} not found.`);
    await deleteCapability(asset.id);
    invalidateAssetCache();
    return c.json({ ok: true });
  });

  /* ── 提示词模板库（统一资产体系：asset type='prompt_template'，subtype=功能分类）── */

  app.get("/api/v1/prompt-templates", async (c) => {
    await requireAdmin(c);
    const kind = c.req.query("kind");
    const assets = await getCachedAssets({ type: "prompt_template", ...(kind ? { subtype: kind } : {}) });
    const templates = [];
    for (const asset of assets) {
      // These versioned resource definitions have their own editors and are not template.md rules.
      if (VERSIONED_PROMPT_RESOURCE_SUBTYPES.has(asset.subtype ?? "")) continue;
      const content = await getCachedContent(asset.id, "template.md").catch(() => null);
      templates.push({
        id: asset.slug,
        assetId: asset.id,
        kind: asset.subtype,
        name: asset.title,
        content: content ?? "",
        tags: asset.tags,
        enabled: asset.visibility === "public" && asset.reviewStatus === "approved",
      });
    }
    const library = await readPromptLibrary();
    if (library && (!kind || kind === "brainstorm-synopsis")) {
      const current = library.templates.filter(t => t.business === "writing" && t.step === "synopsis-style")
        .map(t => ({ id: t.id, kind: "brainstorm-synopsis", name: t.name, content: t.content, tags: t.tags, enabled: t.enabled }));
      const combined = [...templates.filter(t => t.kind !== "brainstorm-synopsis"), ...current];
      return c.json({ templates: combined, total: combined.length });
    }
    return c.json({ templates, total: templates.length });
  });

  // 新增/整体更新（id 主键：存在即替换）。写库后重载资产缓存，立即生效。
  app.put("/api/v1/prompt-templates/:id", async (c) => {
    await requireAdmin(c);
    const id = (c.req.param("id") ?? "").trim();
    const body = await readJsonRecord(c.req.raw);
    const str = (key: string, fallback = ""): string => {
      const value = body[key];
      return typeof value === "string" ? value.trim() : fallback;
    };
    const kind = str("kind");
    const name = str("name");
    const content = typeof body.content === "string" ? body.content : "";
    if (!id || !kind || !name || !content.trim()) throw badRequest("id、kind、name、content 必填。");
    if (VERSIONED_PROMPT_RESOURCE_SUBTYPES.has(kind)) throw badRequest(VERSIONED_PROMPT_EDITOR_MESSAGE);
    await legacyPromptAsset(id);
    const tags = Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === "string") : [];
    const enabled = body.enabled !== false;
    if (kind === "brainstorm-synopsis" && await readPromptLibrary()) {
      await updatePromptLibrary(library => {
        const previous = library.templates.find(t => t.id === id);
        if (previous && (previous.business !== "writing" || previous.step !== "synopsis-style")) throw badRequest("模板所属步骤不一致。");
        const template = { id, business: "writing" as const, step: "synopsis-style", name, content, tags, enabled, isDefault: previous?.isDefault ?? false, description: previous?.description ?? "书名简介模板" };
        const parsed = PromptTemplateSchema.safeParse(template);
        if (!parsed.success) throw badRequest("模板内容或编号无效。");
        library.templates = [...library.templates.filter(t => t.id !== id), parsed.data];
        validatePromptLibrary(library);
      });
      return c.json({ ok: true, id });
    }
    const registered = await registerAsset({
      type: "prompt_template",
      slug: id,
      title: name,
      subtype: kind,
      source: "user",
      visibility: enabled ? "public" : "private",
      reviewStatus: "approved",
      tags,
      summary: "提示词模板",
    });
    if (!registered) throw badRequest("模板登记失败。");
    await putAssetContent(registered.id, "template.md", content);
    invalidateAssetCache();
    return c.json({ ok: true, id });
  });

  app.delete("/api/v1/prompt-templates/:id", async (c) => {
    await requireAdmin(c);
    const slug = c.req.param("id");
    const asset = await legacyPromptAsset(slug);
    const library = await readPromptLibrary();
    if (library?.templates.some(t => t.id === slug && t.business === "writing" && t.step === "synopsis-style")) {
      await updatePromptLibrary(current => {
        const template = current.templates.find(t => t.id === slug)!;
        template.enabled = false;
        validatePromptLibrary(current);
      });
      return c.json({ ok: true });
    }
    if (!asset) throw notFound(`Prompt template ${slug} not found.`);
    await deleteCapability(asset.id);
    invalidateAssetCache();
    return c.json({ ok: true });
  });

  // Legacy management link now points to candidate review; never mass-replace live covers.
  app.post("/api/v1/tianmo/brainstorm/covers/regenerate", async (c) => {
    await requireAdmin(c);
    return c.json({ error: { code: "COVER_REVIEW_REQUIRED", message: "请到天工封面 → 试生成，预览候选后再应用到脑洞卡。" }, managePath: "/tiangong/covers" }, 409);
  });

  /* ── 转化漏斗事件（查看/使用/搜索/改写；匿名可上报，统计 admin 可读）── */

  app.post("/api/v1/tianmo/funnel/events", async (c) => {
    const body = await readJsonRecord(c.req.raw).catch(() => ({}) as Record<string, unknown>);
    const raw = Array.isArray(body.events) ? body.events : [];
    const visitorId = c.req.header("x-visitor-id") ?? null;
    const { userId } = await identityOf(c);
    const FUNNEL_TYPES = new Set(["item_view", "item_click", "item_use", "search", "rewrite", "scan_generate", "scan_view", "scan_topic_click"]);
    const clean = raw
      .map((event) => event as Record<string, unknown>)
      .filter((event) => typeof event.eventType === "string" && FUNNEL_TYPES.has(event.eventType))
      .slice(0, 50)
      .map((event) => ({
        eventType: event.eventType as FunnelEventInput["eventType"],
        subjectType: typeof event.subjectType === "string" ? event.subjectType.slice(0, 40) : "",
        subjectId: typeof event.subjectId === "string" ? event.subjectId.slice(0, 300) : "",
        subjectTitle: typeof event.subjectTitle === "string" ? event.subjectTitle.slice(0, 300) : "",
        query: typeof event.query === "string" ? event.query.slice(0, 200) : "",
        visitorId,
        userId,
      }));
    if (clean.length === 0) return c.json({ ok: true, recorded: 0 });
    try {
      const recorded = await recordFunnelEvents(clean);
      return c.json({ ok: true, recorded });
    } catch (error) {
      console.warn("[funnel] 事件入库失败（不影响主流程）:", error instanceof Error ? error.message : String(error));
      return c.json({ ok: true, recorded: 0 });
    }
  });

  // 漏斗汇总（admin）：各行为量、热点条目 top、搜索词 top。
  app.get("/api/v1/tianmo/analytics/funnel", async (c) => {
    await requireAdmin(c);
    const days = positiveInteger(c.req.query("days") ?? "30", "days", 365);
    return c.json(await funnelSummary(days));
  });

  /* ── 天魔运行配置（采集间隔/日上限/开关/搜索后端…；platform_config KV，改后 60s 生效）── */

  app.get("/api/v1/tianmo/settings", async (c) => {
    await requireAdmin(c);
    return c.json({ ...await getTianmoSettings(), searchApiKey: "" });
  });

  app.put("/api/v1/tianmo/settings", async (c) => {
    await requireAdmin(c);
    const body = await readJsonRecord(c.req.raw);
    let requestedSearchProvider: string | undefined;
    if (body.searchProvider !== undefined && body.searchProvider !== null) {
      if (!isNativeSearchProvider(body.searchProvider)) {
        throw badRequest("请选择支持的原生联网来源；旧搜索后端已退役。");
      }
      requestedSearchProvider = normalizeNativeSearchProvider(body.searchProvider);
    }
    if (body.searchApiKey !== undefined && body.searchApiKey !== null && typeof body.searchApiKey !== "string") {
      throw badRequest("searchApiKey must be a string.");
    }
    const write = async (key: Parameters<typeof setTianmoSetting>[0], value: unknown): Promise<void> => {
      if (value === undefined || value === null) return;
      await setTianmoSetting(key, String(value));
    };
    if (body.collectIntervalMinutes !== undefined) await write("collectIntervalMinutes", body.collectIntervalMinutes);
    if (body.brainstormEnabled !== undefined) await write("brainstormEnabled", body.brainstormEnabled);
    if (body.brainstormDailyCap !== undefined) await write("brainstormDailyCap", body.brainstormDailyCap);
    if (requestedSearchProvider !== undefined) await setTianmoSetting("searchProvider", requestedSearchProvider);
    if (typeof body.searchApiKey === "string") {
      await setTianmoSetting("searchApiKey", body.searchApiKey, requestedSearchProvider);
    }
    if (body.illustrationQuality !== undefined) await write("illustrationQuality", body.illustrationQuality);
    if (body.synopsisRecipe !== undefined) await write("synopsisRecipe", body.synopsisRecipe);
    return c.json({ ok: true, settings: { ...await getTianmoSettings(), searchApiKey: "" } });
  });

  app.post("/api/v1/tianmo/brainstorm/batch/run", async (c) => {
    await requireAdmin(c);    try {
      // 与自动消费同一套身份逻辑：模型调度器 owner 档（项目配置里只有占位 baseUrl
      // example.invalid，不挂属主身份永远连不上）。统一组件治理 P2-1 收编原内联骨架。
      const result = await runDailyBrainstormBatch({
        aggregateTopics: (limit) => hotboard.aggregate({ limit }),
        buildLLM: async () => {
          const { resolveCallerLLM } = await import("./llm/model-resolver.js");
          const resolved = await resolveCallerLLM({ projectRoot: options.projectRoot, identity: "owner" });
          return { complete: resolved.complete };
        },
        onError: (error, stage) => console.error(`[brainstorm:${stage}]`, error.message),
      });
      return c.json({ ok: true, ...result });
    } catch (error) {
      throw badRequest(error instanceof Error ? error.message : String(error));
    }
  });

  app.get("/api/v1/tianmo/hotboard/aggregate", async (c) => {
    const limit = positiveInteger(c.req.query("limit") ?? "20", "limit", 100);
    // 聚合改读 PG 快照直出（同题=标题归一化合并，跨平台计数），毫秒级。
    const snapshots = await latestHotboardSnapshots();
    const enabledIds = await options.hotboardRuntime?.enabledBoardIds();
    const byTitle = new Map<string, {
      title: string; platforms: Set<string>; bestRank: number; occurrences: HotboardTopicOccurrence[];
    }>();
    for (const snapshot of snapshots) {
      const source = getHotboardSource(snapshot.boardId);
      if (!source || (enabledIds && !enabledIds.includes(snapshot.boardId)) || snapshot.status === "failed") continue;
      for (const [index, raw] of snapshot.items.entries()) {
        const title = typeof raw.title === "string" ? raw.title : "";
        if (!title.trim()) continue;
        const normalized = normalizeHotboardTitle(title);
        if (!normalized) continue;
        const entry = byTitle.get(normalized);
        const rank = index + 1;
        const occurrence = { boardId: snapshot.boardId, boardName: source.name, category: source.category,
          rank, url: typeof raw.url === "string" ? raw.url : "" };
        if (!entry) {
          byTitle.set(normalized, {
            title, platforms: new Set([snapshot.boardId]), bestRank: rank, occurrences: [occurrence],
          });
        } else {
          entry.platforms.add(snapshot.boardId);
          entry.bestRank = Math.min(entry.bestRank, rank);
          entry.occurrences.push(occurrence);
        }
      }
    }
    const topics = [...byTitle.values()]
      .filter((entry) => entry.platforms.size >= 2)
      .sort((a, b) => b.platforms.size - a.platforms.size || a.bestRank - b.bestRank)
      .slice(0, limit)
      .map((entry) => ({
        title: entry.title,
        platformCount: entry.platforms.size,
        occurrences: entry.occurrences,
      }));
    return c.json({ topics });
  });

  // 平台订阅管理(唯一配置源:DB 存储;热榜页展示、检索、聚合、采集管线共用)。
  app.get("/api/v1/tianmo/hotboard/subscriptions", async (c) => {
    if (!options.hotboardRuntime) throw conflict("Hotboard persistence runtime is not configured.");
    const subscriptions = await options.hotboardRuntime.listSubscriptionViews();
    return c.json({
      subscriptions,
      total: subscriptions.length,
      enabledCount: subscriptions.filter((entry) => entry.enabled).length,
    });
  });

  app.put("/api/v1/tianmo/hotboard/subscriptions/:boardId", async (c) => {
    if (!options.hotboardRuntime) throw conflict("Hotboard persistence runtime is not configured.");
    const body = await readJsonRecord(c.req.raw);
    if (typeof body.enabled !== "boolean") throw badRequest("enabled must be a boolean.");
    const updated = await options.hotboardRuntime.setSubscription(c.req.param("boardId"), body.enabled);
    if (!updated) throw notFound(`Hotboard ${c.req.param("boardId")} not found.`);
    return c.json({ subscription: updated });
  });

  // 热榜 → 灵感直通:服务端按 {boardId, itemId} 从缓存榜单解析条目,组装信号簇 run,
  // 复用既有魔改/实体审核/Seed 管线(阶段 2 融合入口)。
  app.post("/api/v1/tianmo/hotboard/inspirations", async (c) => {
    if (!options.tianmoRuntime?.enabled) throw conflict("Tianmo production runtime is disabled.");
    const body = await readJsonRecord(c.req.raw);
    const requested = readHotboardItemRefs(body.items);
    if (requested.length === 0) throw badRequest("items must be a non-empty array of {boardId, itemId}.");
    if (requested.length > 30) throw badRequest("items must contain at most 30 entries.");
    const resolved: Array<{ readonly boardId: string; readonly item: HotboardItem }> = [];
    for (const ref of requested) {
      const board = await hotboard.getBoard(ref.boardId);
      const item = board.items.find((candidate) => candidate.id === ref.itemId);
      if (!item) throw notFound(`Hotboard item ${ref.itemId} not found on board ${ref.boardId}.`);
      if (!resolved.some((entry) => entry.boardId === ref.boardId && entry.item.id === item.id)) {
        resolved.push({ boardId: ref.boardId, item });
      }
    }
    try {
      const run = await options.tianmoRuntime.enqueueHotboardInspiration({ items: resolved });
      (options.scheduleBackground ?? defaultBackground)(options.tianmoRuntime.tick());
      return c.json({ runId: run.id, status: run.status }, 202);
    } catch (error) {
      throw notFound(error instanceof Error ? error.message : String(error));
    }
  });

  app.get("/api/v1/tianmo/hotboard/keyword-boards", async (c) => {
    if (!options.hotboardRuntime) throw conflict("Hotboard persistence runtime is not configured.");
    const boards = await Promise.all(
      (await options.hotboardRuntime.listBoards())
        .filter((board) => board.enabled)
        .map((board) => options.hotboardRuntime!.evaluateKeywordBoard(board)),
    );
    return c.json({ boards: boards.map(({ board, matches, history }) => ({ board, matches, history })) });
  });

  app.post("/api/v1/tianmo/hotboard/keyword-boards", async (c) => {
    await requireAdmin(c);
    if (!options.hotboardRuntime) throw conflict("Hotboard persistence runtime is not configured.");
    const body = await readJsonRecord(c.req.raw);
    const name = requiredString(body.name, "name");
    const keywords = splitKeywords(Array.isArray(body.keywords) ? body.keywords.map(String).join(",") : String(body.keywords ?? ""));
    if (keywords.length === 0) throw badRequest("keywords must contain at least one keyword.");
    return c.json({ board: await options.hotboardRuntime.createBoard({ name, keywords }) }, 201);
  });

  app.put("/api/v1/tianmo/hotboard/keyword-boards/:boardId", async (c) => {
    await requireAdmin(c);
    if (!options.hotboardRuntime) throw conflict("Hotboard persistence runtime is not configured.");
    const body = await readJsonRecord(c.req.raw);
    const keywords = splitKeywords(Array.isArray(body.keywords) ? body.keywords.map(String).join(",") : String(body.keywords ?? ""));
    if (keywords.length === 0) throw badRequest("keywords must contain at least one keyword.");
    const board = await options.hotboardRuntime.updateBoard({
      id: c.req.param("boardId"),
      name: requiredString(body.name, "name"),
      keywords,
      enabled: body.enabled === undefined ? true : body.enabled === true,
    });
    if (!board) throw notFound(`Keyword board ${c.req.param("boardId")} not found.`);
    return c.json({ board });
  });

  app.delete("/api/v1/tianmo/hotboard/keyword-boards/:boardId", async (c) => {
    await requireAdmin(c);
    if (!options.hotboardRuntime) throw conflict("Hotboard persistence runtime is not configured.");
    if (!(await options.hotboardRuntime.deleteBoard(c.req.param("boardId")))) {
      throw notFound(`Keyword board ${c.req.param("boardId")} not found.`);
    }
    return c.json({ deleted: true });
  });

  // 封榜历史:某关键词/标题在各平台近期快照中的名次回看。
  app.get("/api/v1/tianmo/hotboard/boards/:boardId/history", async (c) => {
    if (!options.hotboardRuntime) throw conflict("Hotboard persistence runtime is not configured.");
    if (!getHotboardSource(c.req.param("boardId"))) throw notFound(`Hotboard ${c.req.param("boardId")} not found.`);
    const keyword = requiredString(c.req.query("keyword"), "keyword");
    const limit = positiveInteger(c.req.query("limit") ?? "60", "limit", 200);
    return c.json({
      history: await options.hotboardRuntime.rankHistory({
        keyword,
        boardIds: [c.req.param("boardId")],
        limit,
      }),
    });
  });

  app.get("/api/v1/tianmo/inspirations", async (c) => {
    const reviewBySeed = new Map(
      (await listSeedReviews()).map((record) => [String(record.seed.id ?? ""), record]),
    );
    return c.json({
      inspirations: (await loadTianmoSeeds()).map((seed) => ({ seed, review: reviewBySeed.get(seed.id) ?? null })),
    });
  });

  app.post("/api/v1/tianmo/inspirations", async (c) => {
    if (!options.tianmoRuntime?.enabled) throw conflict("Tianmo production runtime is disabled.");
    const body = await readJsonRecord(c.req.raw);
    const sourceRunId = requiredString(body.sourceRunId, "sourceRunId");
    const clusterId = requiredString(body.clusterId, "clusterId");
    try {
      const run = await options.tianmoRuntime.enqueueSignalInspiration(sourceRunId, clusterId);
      (options.scheduleBackground ?? defaultBackground)(options.tianmoRuntime.tick());
      return c.json({ runId: run.id, status: run.status }, 202);
    } catch (error) {
      throw notFound(error instanceof Error ? error.message : String(error));
    }
  });

  app.get("/api/v1/tianmo/seeds/:seedId", async (c) => {
    const seed = (await loadTianmoSeeds()).find((candidate) => candidate.id === c.req.param("seedId"));
    if (!seed) throw notFound(`Tianmo seed ${c.req.param("seedId")} not found.`);
    return c.json({ seed, review: await readSeedReview(seed.id) });
  });

  app.post("/api/v1/tianmo/seeds/:seedId/review", async (c) => {
    const seedId = c.req.param("seedId");
    const sourceSeed = (await loadTianmoSeeds()).find((seed) => seed.id === seedId);
    if (!sourceSeed) throw notFound(`Tianmo seed ${seedId} not found.`);
    const body = await readJsonRecord(c.req.raw);
    const decision = body.decision;
    if (decision !== "approve" && decision !== "reject") throw badRequest("Seed review decision must be approve or reject.");
    // 审核人只认请求身份：body 里自报 reviewer 等于可以替任何人签字。
    const reviewer = (await identityOf(c)).userId;
    if (!reviewer) throw forbidden("请先登录后再审阅。");
    const updatedAt = now();
    const reviewResult = TianyanEntityReviewSchema.safeParse({
      status: decision === "approve" ? "approved" : "rejected",
      analysisDigest: body.analysisDigest,
      reviewedAt: updatedAt,
      reviewer,
      emptyAnalysisConfirmed: body.emptyAnalysisConfirmed,
      resolutions: body.resolutions,
    });
    if (!reviewResult.success) throw badRequest(reviewResult.error.issues.map((issue) => issue.message).join("; "));
    const entityReview = reviewResult.data;
    let reviewedSeed: SimulationSeed;
    try {
      validateTianyanEntityReview(sourceSeed, entityReview);
      reviewedSeed = decision === "approve"
        ? approveSimulationSeed(sourceSeed, entityReview)
        : SimulationSeedSchema.parse({ ...sourceSeed, status: "rejected" });
    } catch (error) {
      throw badRequest(error instanceof Error ? error.message : String(error));
    }
    return c.json(await saveSeedReview({ seed: reviewedSeed, entityReview, updatedAt }));
  });

  app.post("/api/v1/tianmo/seeds/:seedId/apply", async (c) => {
    const seed = await loadApprovedTianmoSeed(c.req.param("seedId"));
    const body = await readJsonRecord(c.req.raw);
    const bookId = requiredString(body.bookId, "bookId");
    try {
      return c.json(await applyTianmoSeedToBook({
        projectRoot: options.projectRoot,
        bookId,
        seed,
        evidence: await loadTianmoSeedEvidence(seed),
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/not found/u.test(message)) throw notFound(message);
      throw badRequest(message);
    }
  });

  app.post("/api/v1/tianmo/seeds/:seedId/create-book", async (c) => {
    const seed = await loadApprovedTianmoSeed(c.req.param("seedId"));
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const body = await readJsonRecord(c.req.raw);
    let bookId: string;
    try {
      bookId = assertSafeBookId(requiredString(body.bookId, "bookId"), "bookId");
    } catch (error) {
      throw badRequest(error instanceof Error ? error.message : String(error));
    }
    // 这条路由不在 /books/:id 下，assertBookAccess 罩不到；不验归属的话，
    // 任何人拿着别人的 bookId 调它，创作流水线就往别人的书里覆盖式写内容。
    {
      const { userId } = await identityOf(c);
      const owner = await bookOwnerId(bookId).catch(() => undefined as string | null | undefined);
      if (owner && owner !== userId) throw forbidden("这不是你的书。");
    }
    const input: CreationLoopStartInput = {
      loopId: workflowIdentifier(body.workflowId, `creation-${randomUUID()}`),
      bookId,
      platform: body.platform === undefined ? "qidian" : readPlatform(body.platform),
      language: body.language === undefined ? "zh" : readLanguage(body.language),
      inspiration: buildTianmoStoryBrief(seed, await loadTianmoSeedEvidence(seed)),
      genreId: body.genreId === undefined ? seed.genre : requiredString(body.genreId, "genreId"),
      style: body.style === undefined ? "克制、具象" : requiredString(body.style, "style"),
      templateIds: readStringArray(body.templateIds ?? [], "templateIds", true),
      targetChapters: positiveInteger(body.targetChapters ?? 200, "targetChapters", 100_000),
      chapterWordCount: boundedInteger(body.chapterWordCount ?? 3_000, "chapterWordCount", 1_000, 100_000),
      approvalPolicy: body.approvalPolicy === undefined ? "review" : readApprovalPolicy(body.approvalPolicy),
    };
    try {
      const workflow = await runtime.startCreationLoop(input);
      scheduleRuntime(options, runtime);
      return c.json({ workflow }, 202);
    } catch (error) {
      throw runtimeError(error);
    }
  });
  app.post("/api/v1/books/:bookId/index", async (c) => {
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const body = await readJsonRecord(c.req.raw);
    const workflowId = workflowIdentifier(body.workflowId, `index-${randomUUID()}`);
    try {
      const workflow = await runtime.startNovelIndex({
        workflowId,
        bookId: c.req.param("bookId"),
      });
      scheduleRuntime(options, runtime);
      return c.json({ workflow }, 202);
    } catch (error) {
      throw runtimeError(error);
    }
  });

  app.get("/api/v1/books/:bookId/index", async (c) => {
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    try {
      const projection = await runtime.readBookIndex(c.req.param("bookId"));
      if (!projection.index && !projection.workflow) throw notFound(`Tianwang index for ${c.req.param("bookId")} not found.`);
      return c.json(projection);
    } catch (error) {
      throw runtimeError(error);
    }
  });

  app.get("/api/v1/index-workflows/:workflowId/events", async (c) => {
    /*
     * 工作流按主人隔离：workflow_streams.owner_user_id 由事件写入时认定。
     * 没主人的（后台工厂跑的）人人可读——它不属于谁；有主人的只有主人能读。
     * 这条路由不在 /books/:id 下，拿不到 assertBookAccess 的保护，得自己查。
     */
    const workflowId = c.req.param("workflowId");
    const { userId } = await identityOf(c);
    if (!(await canReadWorkflow(workflowId, userId).catch(() => true))) {
      return c.json({ error: "NOT_YOUR_WORKFLOW", message: "这不是你的工作流。" }, 403);
    }
    return durableWorkflowEvents(c, requiredTianwangRuntime(options.tianwangRuntime), "novel-index");
  });

  app.post("/api/v1/books/:bookId/deconstructions", async (c) => {
    if (!(await featureAllowedForRequest(c, "deconstruct.run"))) {
      return c.json({ error: { code: "MEMBERSHIP_REQUIRED", message: "拆书需要相应权益：当前账号未包含「发起拆书」，请升级套餐后使用。" } }, 403);
    }
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const body = await readJsonRecord(c.req.raw);
    const license = TianwangLicenseSchema.safeParse(body.license);
    if (!license.success) throw badRequest("license must be owned, licensed or public-domain.");
    const stages = readStringArray(body.stages, "stages").map((stage) => {
      const parsed = NovelTemplateStageSchema.safeParse(stage);
      if (!parsed.success) throw badRequest(`Unsupported Tianwang stage: ${stage}.`);
      return parsed.data;
    });
    try {
      const started = await runtime.startDeconstruction({
        workflowId: workflowIdentifier(body.workflowId, `deconstruct-${randomUUID()}`),
        bookId: c.req.param("bookId"),
        author: requiredString(body.author, "author"),
        license: license.data,
        version: requiredString(body.version, "version"),
        genres: readStringArray(body.genres, "genres"),
        stages,
        ...(typeof body.thinking === "boolean" ? { thinking: body.thinking } : {}),
        // 只拆前 N 章（验证用）。不传就拆全本。
        ...(typeof body.chapterLimit === "number" && body.chapterLimit > 0
          ? { chapterLimit: Math.floor(body.chapterLimit) }
          : {}),
      });
      return c.json({ deconstruction: started }, 202);
    } catch (error) {
      throw runtimeError(error);
    }
  });

  /**
   * 全部拆书任务（师傅形态）。
   *
   * 数据来自 `book_catalog`：当前归哪位师傅、阶段内进度、失败在哪一关。
   * 列表页不查图谱——那要几十条 Cypher，翻列表不该付这个代价。
   */
  app.get("/api/v1/deconstructions", async (c) => {
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    return c.json({ deconstructions: await runtime.listDeconstructions() });
  });

  /**
   * 一本书的完整拆书视图：七位师傅各自的状态、**实际产出**与门禁判定。
   *
   * 这一页会真去 Neo4j 数一遍。比列表贵，但它要回答的是「东西到底进图谱了没有」，
   * 而便宜的答案（读步骤自述）恰恰是不可信的那个——353 步全绿却空库就是这么来的。
   */
  const deconstructionReads = new Map<string, Promise<Awaited<ReturnType<StudioTianwangRuntime["readDeconstruction"]>>>>();
  app.get("/api/v1/deconstructions/:slug", async (c) => {
    const gated = await platformSampleGate(c, c.req.param("slug"));
    if (gated) return gated;
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const slug = c.req.param("slug");
    const userId = (await identityOf(c)).userId;
    const includeAssets = c.req.query("assets") === "1";
    const [owner] = await queryStrict<{ owned: boolean }>(`SELECT (${DECONSTRUCTION_OWNER_SQL}) AS owned FROM book_catalog bc WHERE bc.slug=$2`, [userId, slug]);
    const key = JSON.stringify([userId, slug, includeAssets]);
    let pending = deconstructionReads.get(key);
    if (!pending) {
      pending = runtime.readDeconstruction(slug, includeAssets, owner?.owned === true).then(async view => view && ({ ...view,
        ...(includeAssets && !view.categories ? { categories: await runtime.listAssetCategories(slug) } : {}) }));
      deconstructionReads.set(key, pending);
    }
    let view;
    try { view = await pending; }
    finally { if (deconstructionReads.get(key) === pending) deconstructionReads.delete(key); }
    if (!view) throw notFound(`没有找到《${slug}》的拆书记录`);
    if (owner?.owned) return c.json({ deconstruction: view });
    const { execution: _execution, usageTokens: _tokens, usageCostUsd: _cost, failedReason: _failure, expertsError: _expertsError, activityMessage: _activity, ...published } = view;
    return c.json({ deconstruction: { ...published, failedReason: null, unavailableChapters: [], masters: view.masters.map(master => ({ ...master, gates: [] })) } });
  });

  /**
   * 重置一本卡住的拆书。
   *
   * 长流程被 kill -9 时来不及写失败状态，书就永远停在中间那一关：既不推进，
   * 也因为防重入守卫而不允许重开——只能改数据库。这个入口是它的自愈手段。
   *
   * 判据是「多久没动」而不是光看状态：正在跑的任务会持续刷新 stage_at，
   * 只看状态就放行等于允许对一个真在跑的任务再开一个。确定它已经死了的话
   * 传 force。
   */
  app.post("/api/v1/deconstructions/:slug/reset", async (c) => {
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const body = await readOptionalJsonRecord(c.req.raw);
    const outcome = await runtime.resetDeconstruction(
      c.req.param("slug"), body?.force === true,
    );
    // 拒绝不是错误，是「现在还不能重置」——用 409 让前端能把原因原样显示。
    return c.json({ reset: outcome }, outcome.ok ? 200 : 409);
  });

  /** 左栏资产目录：拆出了哪些类别、各多少条。 */
  app.get("/api/v1/deconstructions/:slug/assets", async (c) => {
    const gated = await platformSampleGate(c, c.req.param("slug"));
    if (gated) return gated;
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const [book] = await queryStrict<{ title: string }>("SELECT title FROM book_catalog WHERE slug=$1", [c.req.param("slug")]);
    return c.json({ title: book?.title ?? c.req.param("slug"), categories: await runtime.listAssetCategories(c.req.param("slug")) });
  });

  /**
   * 拆书执行活动的实时流（SSE，广播订阅，无轮询）。
   *
   * 状态机每次落库（换关/进度/暂停/完成/失败）都会写一条 workbench_events
   * 广播（见 core deconstruction-state.ts 的 emitDeconstructionActivity），
   * 这里按 slug 推给前端：页面上的滚动执行行、执行中/完成的即时状态同步
   * 都吃这一条流。仅属主可订阅——围观者看发布结果，不看执行过程。
   */
  app.get("/api/v1/deconstructions/:slug/events", async (c) => {
    const slug = c.req.param("slug");
    const userId = (await identityOf(c)).userId;
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先授权登录后再使用。" } }, 401);
    const [owner] = await queryStrict<{ owned: boolean }>(
      `SELECT (${DECONSTRUCTION_OWNER_SQL}) AS owned FROM book_catalog bc WHERE bc.slug=$2`, [userId, slug]);
    if (!owner?.owned) return c.json({ error: { code: "FORBIDDEN", message: "只有拆书记录的属主能观看执行过程。" } }, 403);
    const hub = sharedWorkbenchEventHub();
    return streamSSE(c, async (stream) => {
      let stopped = false, pumping = false, again = false, unwatch: (() => void) | undefined, keepAlive: ReturnType<typeof setInterval> | undefined;
      let closed!: () => void;
      const ended = new Promise<void>(resolve => { closed = resolve; });
      const cleanup = () => { if (stopped) return; stopped = true; unwatch?.(); if (keepAlive) clearInterval(keepAlive); closed(); };
      stream.onAbort(cleanup);
      await stream.writeSSE({ event: "ping", data: "{}" });
      const raw = c.req.header("Last-Event-ID") ?? c.req.query("after");
      let cursor = raw && /^\d+$/.test(raw) ? Number(raw) : null;
      // 首连回放：?backfill=N 时从 latest-N 起读（断线重连带 after，不吃这个参数）。
      const backfillRaw = c.req.query("backfill");
      const backfill = backfillRaw && /^\d+$/.test(backfillRaw) ? Math.min(100, Math.max(1, Number(backfillRaw))) : 0;
      const pump = async () => {
        if (stopped) return;
        if (pumping) { again = true; return; }
        pumping = true;
        try {
          do {
            again = false;
            const latest = await workbenchCursor(requirePool(), slug);
            if (cursor === null && backfill > 0) {
              cursor = Math.max(0, latest - backfill);
            } else if (cursor === null || !Number.isSafeInteger(cursor) || cursor > latest) {
              cursor = latest;
              await stream.writeSSE({ id: String(cursor), event: "stream:resync", data: JSON.stringify({ slug }) });
            }
            const events = await hub.read(slug, cursor);
            for (const event of events) {
              // activity=状态机消息；llm=读取原文字数进度（统一执行日志流）。
              if (event.event !== "deconstruction:activity" && event.event !== "deconstruction:llm") { cursor = event.sequence; continue; }
              await stream.writeSSE({ id: String(event.sequence), event: event.event, data: JSON.stringify(event.data) });
              cursor = event.sequence;
            }
            if (events.length === 100) again = true;
          } while (again && !stopped);
        } catch { cleanup(); }
        finally { pumping = false; }
      };
      unwatch = await hub.watch(slug, () => { void pump(); });
      if (stopped) unwatch();
      else {
        await pump();
        keepAlive = setInterval(() => { void stream.writeSSE({ event: "ping", data: "{}" }).catch(() => cleanup()); }, 30_000);
        keepAlive.unref?.();
        await ended;
      }
    });
  });

  app.get("/api/v1/deconstructions/:slug/entities/:entityId/dossier", async (c) => {
    const gated = await platformSampleGate(c, c.req.param("slug"));
    if (gated) return gated;
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const dossier = await runtime.readEntityDossier(c.req.param("slug"), c.req.param("entityId"));
    return dossier ? c.json(dossier) : c.json({error: "档案不存在或无权访问"}, 404);
  });

  /** 补提炼境界天梯（天梯师上线前拆完的书）：用已拆出的循环跑一次天梯师。 */
  app.post("/api/v1/deconstructions/:slug/realm-ladder", async (c) => {
    const gated = await platformSampleGate(c, c.req.param("slug"));
    if (gated) return gated;
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    try {
      return c.json({ ladder: await runtime.extractRealmLadder(c.req.param("slug")) });
    } catch (error) {
      return c.json({ error: { code: "REALM_LADDER_FAILED", message: error instanceof Error ? error.message : String(error) } }, 409);
    }
  });

  /** 翻一整类资产。1440 章不可能一次全给，靠 offset 分页。 */
  app.get("/api/v1/deconstructions/:slug/assets/:kind", async (c) => {
    const gated = await platformSampleGate(c, c.req.param("slug"));
    if (gated) return gated;
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const offset = Number(c.req.query("offset") ?? 0);
    return c.json(await runtime.readAssetPage(
      c.req.param("slug"), c.req.param("kind"), Number.isFinite(offset) ? offset : 0,
    ));
  });

  /** 整本拆书成果打包下载：每类资产一个 Markdown，内容与详情页资产浏览一致。 */
  app.get("/api/v1/deconstructions/:slug/export", async (c) => {
    const slug = c.req.param("slug");
    const gated = await platformSampleGate(c, slug);
    if (gated) return gated;
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const [[book], categories] = await Promise.all([
      queryStrict<{ title: string }>("SELECT title FROM book_catalog WHERE slug=$1", [slug]),
      runtime.readAssetExport(slug),
    ]);
    const files = deconstructionExportFiles(book?.title ?? slug, categories);
    if (!files) return c.json({ error: { code: "DECONSTRUCTION_EMPTY", message: "这本书还没有可下载的拆书成果。" } }, 409);
    return zipDownload(c, files, `${safeFileName(book?.title ?? slug)}-拆书成果.zip`);
  });

  /**
   * 叫停 / 续跑。
   *
   * 暂停不是立刻生效的：编排器在每位师傅之间、纪事师每批章纲之间查一次标记，
   * 正在跑的那一批（十章的模型调用）会先跑完。想立刻断只能杀进程，
   * 那会丢掉这一批——不值得。
   */
  app.post("/api/v1/deconstructions/:slug/pause", async (c) => {
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const paused = await runtime.pauseDeconstruction(c.req.param("slug"));
    return c.json({
      paused,
      message: paused
        ? "已叫停。正在跑的那一批会先跑完，之后就停下，进度保留。"
        : "这本书不在拆解中，无需暂停。",
    }, paused ? 200 : 409);
  });

  app.post("/api/v1/deconstructions/:slug/resume", async (c) => {
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const text = await c.req.text();
    const parsed = text ? z.object({ remaining: z.boolean().optional(), replayProfiles: z.boolean().optional(),
      service: z.string().optional(), model: z.string().optional(), thinking: z.boolean().optional() }).strict().parse(JSON.parse(text)) : undefined;
    const scope = parsed ? { ...(parsed.thinking !== undefined ? { thinking: parsed.thinking } : {}), ...(parsed.remaining !== undefined ? { remaining: parsed.remaining } : {}),
      ...(parsed.replayProfiles !== undefined ? { replayProfiles: parsed.replayProfiles } : {}) } : undefined;
    let resumed: void | boolean;
    try {
      resumed = scope ? await runtime.resumeDeconstruction(c.req.param("slug"), scope) : await runtime.resumeDeconstruction(c.req.param("slug"));
    } catch (error) { throw runtimeError(error); }
    if (resumed === false) return c.json({ resumed: false, message: "上一轮拆书尚未退出，请等待当前批次停止后继续。" }, 409);
    return c.json({ resumed: true, message: scope?.replayProfiles
      ? "已开始补档：重跑关系抽取、角色档案与验收，已有章纲和实体全部保留。"
      : "已续跑，从当前进度接着拆（已完成的章不会重做）。" });
  });

  /**
   * 补拆漏章（老板裁决 2026-10-20）。
   *
   * 与「续跑」「从头重拆」是三件不同的事：续跑接着没拆完的进度走流水线；从头重拆
   * 清空重来；补拆只对账范围内每一章——悬空章补标记、原文无内容的登记为拆不出——
   * 再在后台逐章补拆模型侧失败的章，只补章纲和出场实体，不动 stage、不进七师流水线。
   * 已拆完的书也能补，这是存量漏章的唯一出路。
   */
  app.post("/api/v1/deconstructions/:slug/repair-chapters", async (c) => {
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const text = await c.req.text();
    const parsed = text ? z.object({ service: z.string().optional(), model: z.string().optional(), thinking: z.boolean().optional() }).strict().parse(JSON.parse(text)) : undefined;
    try {
      const ticket = await runtime.repairDeconstructionChapters(c.req.param("slug"), parsed && { thinking: parsed.thinking });
      return c.json(ticket, ticket.started ? 202 : 200);
    } catch (error) { throw runtimeError(error); }
  });

  app.get("/api/v1/tianwang/knowledge-graph/status", (c) => {
    return c.json(requiredTianwangRuntime(options.tianwangRuntime).knowledgeGraphStatus());
  });

  /**
   * 拆书专家团 —— 六师的职责、规则、边界与门禁。
   *
   * 直接从 `DECONSTRUCTION_MASTERS` 出，不查 `deconstruction_master` 表：
   * 那张表是这份定义的投影（`seedDeconstructionMasters()` 启动时同步），
   * 读投影只会多一次 IO 和一个「表和代码不一致」的失败模式。数据库挂了
   * 这个接口也照样能答——专家团是静态定义，不是运行时状态。
   *
   * 运行时状态（某本书现在归哪位师傅、卡在哪一关）在
   * `GET /api/v1/deconstructions/:workflowId`，两者刻意分开。
   */
  app.get("/api/v1/tianwang/masters", (c) => {
    return c.json({
      masters: DECONSTRUCTION_MASTERS.map((master, position) => ({
        ...master,
        position,
        /** 这位师傅负责的门禁，前端不用自己按 masterId 过滤一遍。 */
        gateDetails: DECONSTRUCTION_GATES.filter((gate) => gate.master === master.id),
      })),
      stages: DECONSTRUCTION_STAGE_IDS,
    });
  });

  app.get("/api/v1/tianwang/novel-skills", async (c) => {
    try {
      return c.json({ skills: await requiredTianwangRuntime(options.tianwangRuntime).listNovelSkills() });
    } catch (error) {
      throw runtimeError(error);
    }
  });

  app.post("/api/v1/tianwang/skills/:skillId/query", async (c) => {
    const body = await readJsonRecord(c.req.raw);
    try {
      return c.json(await requiredTianwangRuntime(options.tianwangRuntime).queryNovelSkill({
        skillId: c.req.param("skillId"),
        query: requiredString(body.query, "query"),
        limit: positiveInteger(body.limit ?? 5, "limit", 100),
      }));
    } catch (error) {
      throw runtimeError(error);
    }
  });

  app.get("/api/v1/tianwang/skills/:skillId/assets/:assetId", async (c) => {
    try {
      return c.json(await requiredTianwangRuntime(options.tianwangRuntime).readNovelSkillAsset({
        skillId: c.req.param("skillId"),
        assetId: c.req.param("assetId"),
      }));
    } catch (error) {
      throw runtimeError(error);
    }
  });

  app.get("/api/v1/tianwang/skills/:skillId/evidence/:nodeId", async (c) => {
    try {
      return c.json(await requiredTianwangRuntime(options.tianwangRuntime).readNovelSkillEvidence({
        skillId: c.req.param("skillId"),
        nodeId: c.req.param("nodeId"),
        maxCharacters: positiveInteger(c.req.query("maxCharacters") ?? "2000", "maxCharacters", 100_000),
        offset: boundedInteger(c.req.query("offset") ?? "0", "offset", 0, Number.MAX_SAFE_INTEGER),
      }));
    } catch (error) {
      throw runtimeError(error);
    }
  });

  app.get("/api/v1/tianwang/skills/:skillId/graph/neighbors/:nodeId", async (c) => {
    try {
      return c.json(await requiredTianwangRuntime(options.tianwangRuntime).exploreNovelSkillGraph({
        skillId: c.req.param("skillId"),
        nodeId: c.req.param("nodeId"),
      }));
    } catch (error) {
      throw runtimeError(error);
    }
  });

  app.post("/api/v1/books/:bookId/creation-loops", async (c) => {
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const body = await readJsonRecord(c.req.raw);
    const input: CreationLoopStartInput = {
      loopId: workflowIdentifier(body.workflowId, `creation-${randomUUID()}`),
      bookId: c.req.param("bookId"),
      platform: readPlatform(body.platform),
      language: readLanguage(body.language),
      inspiration: requiredString(body.inspiration, "inspiration"),
      genreId: requiredString(body.genreId, "genreId"),
      style: requiredString(body.style, "style"),
      templateIds: readStringArray(body.templateIds ?? [], "templateIds", true),
      targetChapters: positiveInteger(body.targetChapters, "targetChapters", 100_000),
      chapterWordCount: boundedInteger(body.chapterWordCount, "chapterWordCount", 1_000, 100_000),
      approvalPolicy: readApprovalPolicy(body.approvalPolicy),
    };
    try {
      const workflow = await runtime.startCreationLoop(input);
      scheduleRuntime(options, runtime);
      return c.json({ workflow }, 202);
    } catch (error) {
      throw runtimeError(error);
    }
  });

  /*
   * 工作流按主人隔离：owner 由事件写入时认定（pg-event-store.append）。
   * 这一族路由不在 /books/:id 下，assertBookAccess 罩不到，得自己查。
   * 无主（后台工厂）人人可读；有主人的只有主人能进，403 不暴露存在性细节。
   */
  const assertWorkflowAccess = async (c: Context, workflowId: string): Promise<void> => {
    const { userId } = await identityOf(c);
    if (!(await canReadWorkflow(workflowId, userId).catch(() => true))) {
      throw forbidden("这不是你的工作流。");
    }
  };

  app.get("/api/v1/creation-loops/:workflowId", async (c) => {
    await assertWorkflowAccess(c, c.req.param("workflowId"));
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const workflowId = c.req.param("workflowId");
    const classified = await runtime.classifyWorkflow(workflowId);
    if (classified?.kind !== "creation-loop") throw notFound(`Creation Loop ${workflowId} not found.`);
    return c.json({ workflow: await runtime.readWorkflow(workflowId) });
  });

  app.post("/api/v1/creation-loops/:workflowId/review", async (c) => {
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    const workflowId = c.req.param("workflowId");
    await assertWorkflowAccess(c, workflowId);
    await assertWorkflowKind(runtime, workflowId, "creation-loop");
    // 这条直连 harness，不经过 CreationLoopService 的编剧室闸门：多人共创的书一律走编剧室。
    const bookOfWorkflow = (await queryStrict<{ book_id: string | null }>(
      "SELECT book_id FROM workflow_streams WHERE workflow_id = $1", [workflowId],
    ).catch(() => []))[0]?.book_id;
    if (bookOfWorkflow && needsRoomGate(await bookWriters(bookOfWorkflow))) {
      return c.json({ error: { code: "WRITERS_ROOM", message: "这是多人共创的书：闸门由当值主笔提交、编剧室评审，不能直接确认。" } }, 409);
    }
    const workflow = await reviewWorkflow(runtime, workflowId, await readJsonRecord(c.req.raw));
    scheduleRuntime(options, runtime);
    return c.json({ workflow });
  });

  app.post("/api/v1/creation-loops/:workflowId/resume", async (c) => {
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    await assertWorkflowAccess(c, c.req.param("workflowId"));
    await assertWorkflowKind(runtime, c.req.param("workflowId"), "creation-loop");
    try {
      const workflow = await runtime.resume(c.req.param("workflowId"));
      scheduleRuntime(options, runtime);
      return c.json({ workflow });
    } catch (error) {
      throw runtimeError(error);
    }
  });

  app.post("/api/v1/creation-loops/:workflowId/cancel", async (c) => {
    const runtime = requiredTianwangRuntime(options.tianwangRuntime);
    await assertWorkflowAccess(c, c.req.param("workflowId"));
    await assertWorkflowKind(runtime, c.req.param("workflowId"), "creation-loop");
    try {
      return c.json({ workflow: await runtime.cancel(c.req.param("workflowId")) });
    } catch (error) {
      throw runtimeError(error);
    }
  });

  app.get("/api/v1/creation-loops/:workflowId/events", async (c) => {
    await assertWorkflowAccess(c, c.req.param("workflowId"));
    return durableWorkflowEvents(c, requiredTianwangRuntime(options.tianwangRuntime), "creation-loop");
  });

  return app;
}

async function loadTianmoSeeds(): Promise<SimulationSeed[]> {
  const byId = new Map<string, SimulationSeed>();
  for (const run of await listLatestSuccessfulTianmoRuns(100)) {
    const parsed = TianmoServiceCheckpointSchema.safeParse(run.checkpoint);
    if (!parsed.success) continue;
    for (const seed of parsed.data.seeds) if (!byId.has(seed.id)) byId.set(seed.id, seed);
  }
  return [...byId.values()];
}

/**
 * 取一个两侧都批准的种子。「有没有这条记录」与「过没过审」分开报 ——
 * 合成一个 404 的话，作者拒掉的种子会显示成「不存在」。
 */
async function loadApprovedTianmoSeed(seedId: string): Promise<SimulationSeed> {
  const approved = await readApprovedSeed(seedId);
  if (approved) return SimulationSeedSchema.parse(approved);
  if (!(await readSeedReview(seedId))) throw notFound(`Approved Tianmo seed ${seedId} not found.`);
  throw conflict(`Tianmo seed ${seedId} has not passed author review.`);
}

async function loadTianmoSeedEvidence(
  seed: SimulationSeed,
): Promise<Array<{ readonly title: string; readonly sourceUrl: string }>> {
  const sourceIds = new Set(seed.sourceEventIds);
  const byUrl = new Map<string, { readonly title: string; readonly sourceUrl: string }>();
  for (const run of await listTianmoRuns({ limit: 1_000 })) {
    const parsed = TianmoServiceCheckpointSchema.safeParse(run.checkpoint);
    if (!parsed.success) continue;
    for (const item of parsed.data.snapshot?.items ?? []) {
      if (sourceIds.has(item.id) && !byUrl.has(item.sourceUrl)) {
        byUrl.set(item.sourceUrl, { title: item.title, sourceUrl: item.sourceUrl });
      }
    }
  }
  return [...byUrl.values()];
}

function requiredTianwangRuntime(runtime: StudioTianwangRuntime | undefined): StudioTianwangRuntime {
  if (!runtime) throw conflict("Tianwang production runtime is not configured.");
  return runtime;
}



async function assertWorkflowKind(
  runtime: StudioTianwangRuntime,
  workflowId: string,
  kind: StudioWorkflowKind,
): Promise<void> {
  const classified = await runtime.classifyWorkflow(workflowId);
  if (classified?.kind !== kind) {
    throw notFound(`Workflow ${workflowId} not found.`);
  }
}

function scheduleRuntime(options: EngineRouteOptions, runtime: StudioTianwangRuntime): void {
  (options.scheduleBackground ?? defaultBackground)(runtime.tick());
}

async function reviewWorkflow(
  runtime: StudioTianwangRuntime,
  workflowId: string,
  body: Readonly<Record<string, unknown>>,
): Promise<ReturnType<StudioTianwangRuntime["readWorkflow"]>> {
  const decision = body.decision;
  if (decision !== "confirm" && decision !== "reject") throw badRequest("Workflow review decision must be confirm or reject.");
  try {
    return await runtime.review(workflowId, requiredString(body.stepId, "stepId"), {
      decision,
      ...(typeof body.feedback === "string" ? { feedback: body.feedback } : {}),
    });
  } catch (error) {
    throw runtimeError(error);
  }
}

async function durableWorkflowEvents(
  c: Context,
  runtime: StudioTianwangRuntime,
  kind: StudioWorkflowKind,
) {
  const workflowId = requiredString(c.req.param("workflowId"), "workflowId");
  const classified = await runtime.classifyWorkflow(workflowId);
  if (classified?.kind !== kind) throw notFound(`Workflow ${workflowId} not found.`);
  const after = eventCursor(c.req.query("after"), c.req.header("last-event-id"));
  const initial = await runtime.readEvents(workflowId, after);
  if (!(c.req.header("accept") ?? "").includes("text/event-stream")) return c.json({ events: initial });
  return streamSSE(c, async (stream) => {
    let cursor = after;
    const write = async (events: ReadonlyArray<PersistedWorkflowEvent>) => {
      for (const event of events) {
        await stream.writeSSE({ id: String(event.sequence), event: event.type, data: JSON.stringify(event) });
        cursor = event.sequence;
      }
    };
    await write(initial);
    while (!stream.aborted) {
      const events = await runtime.readEvents(workflowId, cursor);
      await write(events);
      if (isTerminal((await runtime.readWorkflow(workflowId, "state")).status)) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  });
}

function workflowIdentifier(value: unknown, fallback: string): string {
  const workflowId = value === undefined ? fallback : requiredString(value, "workflowId");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(workflowId)) throw badRequest("workflowId contains unsupported characters.");
  return workflowId;
}

function readStringArray(value: unknown, name: string, allowEmpty = false): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw badRequest(`${name} must be ${allowEmpty ? "an" : "a non-empty"} array of strings.`);
  }
  return value.map((entry, index) => requiredString(entry, `${name}[${index}]`));
}

function readPlatform(value: unknown): CreationLoopStartInput["platform"] {
  if (value === "tomato" || value === "feilu" || value === "qidian" || value === "other") return value;
  throw badRequest("platform is unsupported.");
}

function readLanguage(value: unknown): CreationLoopStartInput["language"] {
  if (value === "zh" || value === "en") return value;
  throw badRequest("language must be zh or en.");
}

function readApprovalPolicy(value: unknown): CreationLoopStartInput["approvalPolicy"] {
  if (value === "review" || value === "auto") return value;
  throw badRequest("approvalPolicy must be review or auto.");
}

function runtimeError(error: unknown): Error {
  if (error instanceof EngineRouteError) return error;
  if (error instanceof TianwangKnowledgeGraphUnavailableError) {
    return new EngineRouteError(503, error.code, error.message);
  }
  // 已拆完没有可续跑的进度 / 执行锁被占（拆书或补拆在跑）/ 状态机某关已占用：都是给用户的明确状态，不是服务端故障。
  if (error instanceof DeconstructionAlreadyReadyError || error instanceof DeconstructionExecutingError) {
    return new EngineRouteError(409, error.code, error.message);
  }
  if (error instanceof DeconstructionBusyError) return new EngineRouteError(409, "DECONSTRUCTION_BUSY", error.message);
  const message = error instanceof Error ? error.message : String(error);
  // 拆书预匹配命中：这不是服务端故障，是给用户的明确引导（去二创/看进度），409 语义。
  if (message.startsWith("[ALREADY_DECONSTRUCTED]")) {
    return new EngineRouteError(409, "ALREADY_DECONSTRUCTED", message.replace(/^\[ALREADY_DECONSTRUCTED\]/, "").trim());
  }
  if (/not found|ENOENT|no such file/u.test(message)) return notFound(message);
  if (/already exists|leased by another worker|awaiting_review|not awaiting review|only paused or failed|cannot run|requires|no confirmed|is (?:queued|running|succeeded|cancelled)/u.test(message)) {
    return conflict(message);
  }
  return error instanceof Error ? error : new Error(message);
}

function eventCursor(query: string | undefined, header: string | undefined): number {
  const raw = query ?? header ?? "0";
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw badRequest("Event cursor must be a non-negative integer.");
  return value;
}

async function readJsonRecord(request: Request): Promise<Record<string, unknown>> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    throw badRequest("Request body must be valid JSON.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest("Request body must be an object.");
  return value as Record<string, unknown>;
}

async function readOptionalJsonRecord(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text.trim()) return {};
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw badRequest("Request body must be valid JSON.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest("Request body must be an object.");
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw badRequest(`${name} is required.`);
  return value.trim();
}

function positiveInteger(value: unknown, name: string, maximum: number): number {
  const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
  if (!Number.isInteger(parsed) || (parsed as number) < 1 || (parsed as number) > maximum) throw badRequest(`${name} must be an integer between 1 and ${maximum}.`);
  return parsed as number;
}

function boundedInteger(value: unknown, name: string, minimum: number, maximum: number): number {
  const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
  if (!Number.isInteger(parsed) || (parsed as number) < minimum || (parsed as number) > maximum) throw badRequest(`${name} must be an integer between ${minimum} and ${maximum}.`);
  return parsed as number;
}

function isTerminal(status: string): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

function defaultBackground(task: Promise<void>): void {
  void task.catch((error: unknown) => console.error("[skoob-engine] Background workflow failed", error));
}

class EngineRouteError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 422 | 500 | 503;
  readonly code: string;

  constructor(status: 400 | 403 | 404 | 409 | 422 | 500 | 503, code: string, message: string) {
    super(message);
    this.name = "EngineRouteError";
    this.status = status;
    this.code = code;
  }
}

function badRequest(message: string): EngineRouteError {
  return new EngineRouteError(400, "ENGINE_BAD_REQUEST", message);
}

function notFound(message: string): EngineRouteError {
  return new EngineRouteError(404, "ENGINE_NOT_FOUND", message);
}

function forbidden(message: string): EngineRouteError {
  return new EngineRouteError(403, "ENGINE_FORBIDDEN", message);
}

/**
 * 平台级操作门禁：采集计划、触发采集、关键词榜都是全平台共享的运营资源，
 * 一个用户改了全体用户的采集行为跟着变，写权限收 admin。
 */
async function requireAdmin(c: Context): Promise<void> {
  if (!(await isAdminRequest(c))) throw forbidden("平台级操作，仅管理员可执行。");
}

function conflict(message: string): EngineRouteError {
  return new EngineRouteError(409, "ENGINE_CONFLICT", message);
}

function hotboardUnavailable(error: unknown): EngineRouteError {
  return new EngineRouteError(503, "ENGINE_HOTBOARD_UNAVAILABLE", error instanceof Error ? error.message : String(error));
}

/** 灵感直通请求体:{ items: [{boardId, itemId}] }。 */
function readHotboardItemRefs(value: unknown): ReadonlyArray<{ readonly boardId: string; readonly itemId: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const record = entry as Readonly<Record<string, unknown>>;
    const boardId = typeof record.boardId === "string" ? record.boardId.trim() : "";
    const itemId = typeof record.itemId === "string" ? record.itemId.trim() : "";
    return boardId && itemId ? [{ boardId, itemId }] : [];
  });
}

function enrichCandidateName(candidate: Record<string, unknown>): Record<string, unknown> {
  if (candidate.type !== "hotboard" || typeof candidate.board !== "string") return candidate;
  const board = getHotboardSource(candidate.board);
  return board ? { ...candidate, name: board.name } : candidate;
}
