import { createHash, randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { listSources, readSourceRow } from "@skoob/core/db";
import { tianwangSourceWriter } from "./tianwang-source-io.js";
import {
  acquireAndIngestTianwangSource,
  createGutendexSourceProvider,
  ingestTianwangSource,
  rankTianwangSourceCandidates,
  type TianwangFetch,
  type TianwangHostResolver,
  type TianwangSourceProvider,
  type TianwangUploadStorePort,
  type TianwangUpload,
  type TianwangOriginalSource,
} from "@skoob/core";
import {
  createUpload, readUpload, writeUploadPart, completeUpload, readOriginalBytes,
  canWriteUpload,
} from "@skoob/core/db";
import { identityOf } from "./auth-context.js";

export interface TianwangSourceRouteErrors {
  badRequest(message: string): Error;
  notFound(message: string): Error;
  forbidden(message: string): Error;
  conflict(message: string): Error;
  runtime(error: unknown): Error;
}

export interface TianwangSourceRouteOptions {
  readonly projectRoot: string;
  readonly provider?: TianwangSourceProvider;
  readonly fetch?: TianwangFetch;
  readonly resolveHost?: TianwangHostResolver;
  readonly errors: TianwangSourceRouteErrors;
}

/**
 * 母本上传的存储：登记在 Postgres，分片走对象存储的多段上传
 * （替代 `.skoob/tianwang/source-library.sqlite` + 本机磁盘上的分片文件）。
 *
 * 引擎侧只认端口，真实现在这里注入 —— 这样 `@skoob/core` 的主 barrel
 * 不会被拉进 pg 与 S3 客户端。
 */
export const uploadStore: TianwangUploadStorePort = {
  create: (input) => createUpload(input, randomUUID) as Promise<TianwangUpload>,
  read: (uploadId) => readUpload(uploadId) as Promise<TianwangUpload>,
  writePart: (uploadId, part) => writeUploadPart(uploadId, part),
  complete: (uploadId, expectedSha256) =>
    completeUpload(uploadId, expectedSha256) as Promise<TianwangOriginalSource>,
  readOriginal: (sourceId) => readOriginalBytes(sourceId),
};

export function registerTianwangSourceRoutes(app: Hono, options: TianwangSourceRouteOptions): void {
  const provider = options.provider ?? createGutendexSourceProvider();

  app.get("/api/v1/tianwang/source-candidates", async (c) => {
    const title = c.req.query("title")?.trim();
    if (!title) throw options.errors.badRequest("title is required.");
    try {
      const candidates = rankTianwangSourceCandidates(await provider.search({
        title,
        ...(c.req.query("author")?.trim() ? { author: c.req.query("author")!.trim() } : {}),
      }));
      return c.json({ candidates });
    } catch (error) {
      throw options.errors.runtime(error);
    }
  });

  app.post("/api/v1/tianwang/source-acquisitions", async (c) => {
    const body = await readJsonRecord(c.req.raw, options.errors);
    const candidateId = requiredString(body.candidateId, "candidateId", options.errors);
    const title = requiredString(body.title, "title", options.errors);
    const author = optionalString(body.author);
    try {
      const candidates = await provider.search({ title, ...(author ? { author } : {}) });
      const candidate = candidates.find((entry) => entry.id === candidateId);
      if (!candidate) throw options.errors.notFound(`Tianwang source candidate ${candidateId} not found.`);
      const acquired = await acquireAndIngestTianwangSource({
        writer: tianwangSourceWriter(candidate.id),
        store: uploadStore,
        candidate,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.resolveHost ? { resolveHost: options.resolveHost } : {}),
      });
      return c.json({ acquisition: acquired }, 201);
    } catch (error) {
      throw options.errors.runtime(error);
    }
  });

  app.get("/api/v1/tianwang/source-acquisitions/:acquisitionId", async (c) => {
    try {
      // 在途上传的进度（收到哪些分片）只给主人看；列表与成库后的母本阅读
      // 保持平台素材池共享。
      await assertUploadWriteAccess(c, c.req.param("acquisitionId"));
      return c.json({ acquisition: await uploadStore.read(c.req.param("acquisitionId")) });
    } catch (error) {
      throw options.errors.runtime(error);
    }
  });

  app.post("/api/v1/tianwang/uploads", async (c) => {
    const body = await readJsonRecord(c.req.raw, options.errors);
    try {
      const upload = await uploadStore.create({
        sourceId: requiredString(body.sourceId, "sourceId", options.errors),
        title: requiredString(body.title, "title", options.errors),
        author: requiredString(body.author, "author", options.errors),
        fileName: requiredString(body.fileName, "fileName", options.errors),
        byteLength: positiveInteger(body.byteLength, "byteLength", options.errors),
        partSize: positiveInteger(body.partSize, "partSize", options.errors),
      });
      return c.json({ upload }, 201);
    } catch (error) {
      throw options.errors.runtime(error);
    }
  });

  app.put("/api/v1/tianwang/uploads/:uploadId/chunks/:part", async (c) => {
    try {
      await assertUploadWriteAccess(c, c.req.param("uploadId"));
      const upload = await uploadStore.read(c.req.param("uploadId"));
      const partNumber = nonNegativeInteger(c.req.param("part"), "part", options.errors);
      const start = partNumber * upload.partSize;
      const endExclusive = Math.min(upload.byteLength, start + upload.partSize);
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      const suppliedDigest = c.req.header("x-content-sha256");
      if (!suppliedDigest) throw options.errors.badRequest("x-content-sha256 is required.");
      await uploadStore.writePart(upload.id, {
        partNumber,
        start,
        endExclusive,
        total: upload.byteLength,
        bytes,
        sha256: suppliedDigest,
      });
      return c.json({ upload: await uploadStore.read(upload.id) });
    } catch (error) {
      throw options.errors.runtime(error);
    }
  });

  app.post("/api/v1/tianwang/uploads/:uploadId/complete", async (c) => {
    const body = await readJsonRecord(c.req.raw, options.errors);
    try {
      await assertUploadWriteAccess(c, c.req.param("uploadId"));
      const original = await uploadStore.complete(
        c.req.param("uploadId"),
        requiredSha256(body.expectedSha256, "expectedSha256", options.errors),
      );
      const source = await ingestTianwangSource({
        writer: tianwangSourceWriter(original.sourceId),
        sourceId: original.sourceId,
        title: original.title,
        author: original.author,
        originalPath: original.storagePath,
        readOriginal: () => readOriginalBytes(original.sourceId),
      });
      return c.json({ original, source }, 201);
    } catch (error) {
      throw options.errors.runtime(error);
    }
  });

  app.get("/api/v1/tianwang/sources", async (c) => {
    try {
      const state = c.req.query("state");
      if (state && state !== "undeconstructed" && state !== "deconstructed") {
        throw options.errors.badRequest("state must be undeconstructed or deconstructed.");
      }
      if (c.req.query("owned") === "1") {
        const { userId } = await identityOf(c);
        if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录" } }, 401);
        const limit = positiveInteger(Number(c.req.query("limit") ?? "20"), "limit", options.errors);
        if (limit > 50 || state) throw options.errors.badRequest("Owned source pages accept limit <= 50 and no state filter.");
        const after = c.req.query("after");
        if (after && !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(after)) throw options.errors.badRequest("Invalid source cursor.");
        const sources = await listSources({ ownerUserId: userId, after, limit: limit + 1 });
        return c.json({ sources: sources.slice(0, limit), nextCursor: sources.length > limit ? sources[limit - 1]!.sourceId : null });
      }
      // 登记在 PG（原来是扫 .skoob/tianwang/sources/ 目录逐个读 source.json）。
      const sources = await listSources();
      return c.json({ sources: state ? sources.filter((source) => source.state === state) : sources });
    } catch (error) {
      throw options.errors.runtime(error);
    }
  });

  /** 在途上传只认主人：续传分片、收尾、读进度都是写语义。无主存量放行。 */
  async function assertUploadWriteAccess(c: Context, uploadId: string): Promise<void> {
    const { userId } = await identityOf(c);
    if (await canWriteUpload(uploadId, userId)) return;
    throw options.errors.forbidden("这不是你的上传任务。");
  }

  app.get("/api/v1/tianwang/sources/:sourceId", async (c) => {
    try {
      const source = await readSourceRow(c.req.param("sourceId"));
      if (!source) throw options.errors.notFound(`Tianwang source ${c.req.param("sourceId")} not found.`);
      return c.json({ source });
    } catch (error) {
      throw options.errors.runtime(error);
    }
  });
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readJsonRecord(request: Request, errors: TianwangSourceRouteErrors): Promise<Record<string, unknown>> {
  try {
    const value = await request.json() as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw errors.badRequest("Request body must be an object.");
    return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Error && error.message === "Request body must be an object.") throw error;
    throw errors.badRequest("Request body must be valid JSON.");
  }
}

function requiredString(value: unknown, name: string, errors: TianwangSourceRouteErrors): string {
  if (typeof value !== "string" || !value.trim()) throw errors.badRequest(`${name} is required.`);
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function positiveInteger(value: unknown, name: string, errors: TianwangSourceRouteErrors): number {
  if (!Number.isInteger(value) || (value as number) < 1) throw errors.badRequest(`${name} must be a positive integer.`);
  return value as number;
}

function nonNegativeInteger(value: string, name: string, errors: TianwangSourceRouteErrors): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw errors.badRequest(`${name} must be a non-negative integer.`);
  return parsed;
}

function requiredSha256(value: unknown, name: string, errors: TianwangSourceRouteErrors): string {
  const digestValue = requiredString(value, name, errors);
  if (!/^[a-f0-9]{64}$/u.test(digestValue)) throw errors.badRequest(`${name} must be SHA-256.`);
  return digestValue;
}

export const tianwangSourceRouteInternals = { digest };
