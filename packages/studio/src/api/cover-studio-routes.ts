import { createHash } from "node:crypto";
import type { Hono, Context } from "hono";
import { z } from "zod";
import { composeBrainstormPoster, resolveUserModels } from "@skoob/core";
import { coverUrl, getS3, queryStrict, readBook, readCoverObject, canWriteBook } from "@skoob/core/db";
import { validatePlatformCoverConnections, probePlatformCoverConnections } from "./cover-generation.js";
import { identityOf, isAdminRequest, runAsUser } from "./auth-context.js";
import { CoverConfigSchema, defaultCoverConfig, loadCoverConfig, publicCoverStyles, resolveCoverStyle, saveCoverConfig } from "./cover-strategies.js";
import { applyBookCover, createCoverJob, findCoverJobByKey, listCoverJobs, publicCoverJob, readCoverJob, saveRecomposedJob, type CoverInput } from "./cover-jobs.js";

const Typography = z.object({ template: z.enum(["classic", "modern", "suspense", "scifi"]), font: z.enum(["serif", "sans"]),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/), position: z.enum(["top", "bottom"]) });
const Input = z.object({
  bookId: z.string().min(1).max(200).optional(), cardId: z.string().regex(/^bs-[A-Za-z0-9_-]+$/).optional(),
  title: z.string().trim().max(300).default(""), genre: z.string().trim().max(300).default(""),
  synopsis: z.string().max(20000).optional(), prompt: z.string().max(4000).optional(),
  styleId: z.string().max(160).optional(), typography: Typography.optional(),
  author: z.string().trim().max(120).optional(),
});
class CoverApiError extends Error { constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 503, message: string) { super(message); } }
function wrap(handler: (c: Context) => Promise<Response>) {
  return async (c: Context) => {
    try { return await handler(c); }
    catch (error) {
      const status = error instanceof CoverApiError ? error.status : error instanceof z.ZodError ? 400
        : /版本|version|冲突/i.test(error instanceof Error ? error.message : "") ? 409 : 503;
      return c.json({ error: { code: "COVER_REQUEST_FAILED", message: error instanceof z.ZodError ? "封面参数格式不正确" : error instanceof Error ? error.message : "封面服务暂不可用" } }, status);
    }
  };
}
async function owner(c: Context, admin = false): Promise<string> {
  const identity = await identityOf(c);
  if (!identity.userId) throw new CoverApiError(401, "请先登录");
  if (admin && !(await isAdminRequest(c))) throw new CoverApiError(403, "需要平台管理员权限");
  return identity.userId;
}
export async function coverBookMaterial(userId: string, bookId: string) {
  const book = await readBook(bookId);
  // 发起人直接放行；共创者（共同拥有这本书）同样能为它做封面。
  if (!book || (book.ownerUserId !== userId && !await canWriteBook(bookId, userId).catch(() => false))) throw new CoverApiError(404, "作品不存在或无权访问");
  const synopsis = [book.config.synopsis, book.config.description, book.config.premise, book.config.idea]
    .find(value => typeof value === "string" && value.trim()) as string | undefined;
  return { bookId, title: book.title, genre: book.genre, synopsis: synopsis ?? "", coverUrl: await coverUrl(book.coverKey) };
}
async function material(c: Context, userId: string, admin: boolean): Promise<CoverInput> {
  const input = Input.parse(await c.req.json());
  if (input.bookId) {
    const book = await coverBookMaterial(userId, input.bookId);
    input.title ||= book.title; input.genre ||= book.genre; input.synopsis ??= book.synopsis;
  }
  if (input.cardId) {
    if (!admin) throw new CoverApiError(403, "公共脑洞封面由平台管理");
    const rows = await queryStrict<{ title: string; genre: string; synopsis: string }>(
      "SELECT title,genre,synopsis FROM tianmo_brainstorm_card WHERE slug=$1 AND status <> 'expired'", [input.cardId]);
    if (!rows[0]) throw new CoverApiError(404, "脑洞卡不存在");
    input.title = rows[0].title; input.genre = rows[0].genre; input.synopsis = rows[0].synopsis ?? "";
  }
  if (!input.title || !input.genre) throw new CoverApiError(400, "请填写书名和题材");
  return input;
}
async function modelsFor(userId: string) {
  return runAsUser(userId, async () => {
    const model = await resolveUserModels();
    const selected = model?.overrides.image;
    return { image: selected ? typeof selected === "string" ? { model: selected, service: model?.serviceKey ?? "" } : selected : null,
      text: model?.defaultModel ? { model: model.defaultModel, service: model.serviceKey ?? "" } : null };
  });
}

export function registerCoverStudioRoutes(app: Hono, root: string): void {
  app.get("/api/v1/cover-studio/catalog", wrap(async c => {
    const identity = await identityOf(c);
    const config = await loadCoverConfig();
    const genre = c.req.query("genre");
    const matched = config && genre ? resolveCoverStyle(config, { genre }) : null;
    return c.json({ recommendation: matched ? { styleId: matched.style.id, reason: matched.reason } : null, configured: Boolean(config), styles: config ? publicCoverStyles(config) : [], defaultStyleId: config?.defaultStyleId ?? "",
      models: identity.userId ? await modelsFor(identity.userId) : {} });
  }));
  app.get("/api/v1/cover-studio/material/:bookId", wrap(async c => c.json(await coverBookMaterial(await owner(c), (c.req.param("bookId") ?? "")))));
  app.get("/api/v1/admin/covers/config", wrap(async c => {
    const userId = await owner(c, true);
    const defaults = defaultCoverConfig(userId);
    const models = await modelsFor(userId);
    if (models.image) defaults.platformImage = { service: models.image.service ?? "", model: models.image.model };
    if (models.text) defaults.platformText = models.text;
    return c.json({ config: await loadCoverConfig(), defaults, models });
  }));
  app.put("/api/v1/admin/covers/config", wrap(async c => {
    const userId = await owner(c, true);
    const body = z.object({ config: CoverConfigSchema, expectedVersion: z.number().int().nonnegative() }).parse(await c.req.json());
    const incoming = { ...body.config, platformOwnerId: userId };
    if (incoming.autoEnabled || incoming.platformImage.service || incoming.platformImage.model || incoming.platformText.service || incoming.platformText.model) {
      await validatePlatformCoverConnections(root, incoming);
    }
    const config = await saveCoverConfig(incoming, body.expectedVersion);
    return c.json({ config });
  }));
  app.post("/api/v1/admin/covers/probe", wrap(async c => {
    const userId = await owner(c, true);
    const { config } = z.object({ config: CoverConfigSchema }).parse(await c.req.json());
    return c.json(await probePlatformCoverConnections(root, { ...config, platformOwnerId: userId }));
  }));
  app.post("/api/v1/admin/covers/preview", wrap(async c => {
    const userId = await owner(c, true);
    const input = await material(c, userId, true);
    const config = await loadCoverConfig();
    if (!config) throw new CoverApiError(400, "请先初始化并发布封面策略");
    const result = resolveCoverStyle(config, input);
    return c.json({ ...result, promptPreview: ["以下为策划输入预览，实际画面提示词将在文字策划后保存：",
      `故事：${input.title}；题材：${input.genre}`, input.synopsis ?? "", `画风：${result.style.artStyle}`,
      `构图：${result.style.composition}`, `色彩：${result.style.palette}`, `排除：${result.style.negativePrompt}`, input.prompt ?? ""].join("\n") });
  }));
  for (const admin of [false, true]) {
    const prefix = admin ? "/api/v1/admin/covers" : "/api/v1/cover-studio";
    const scope = admin ? "platform" : "user";
    app.get(`${prefix}/jobs`, wrap(async c => {
      const userId = await owner(c, admin);
      const jobs = await listCoverJobs(userId, scope, c.req.query("bookId"));
      return c.json({ jobs: await Promise.all(jobs.map(publicCoverJob)) });
    }));
    app.post(`${prefix}/jobs`, wrap(async c => {
      const userId = await owner(c, admin);
      const key = c.req.header("Idempotency-Key");
      if (!key || key.length > 200) throw new CoverApiError(400, "缺少有效的封面请求标识，请刷新后重试");
      const existing = await findCoverJobByKey(userId, key, scope);
      if (existing) return c.json({ job: await publicCoverJob(existing) }, 202);
      const input = await material(c, userId, admin);
      const config = await loadCoverConfig();
      if (!config) throw new CoverApiError(400, "平台尚未发布封面策略，请联系管理员；已有封面仍可上传");
      resolveCoverStyle(config, input);
      if (!getS3()) throw new CoverApiError(503, "对象存储尚未配置，无法保存封面");
      const job = await createCoverJob({ root, ownerId: userId, input, config, key, platform: admin });
      return c.json({ job: await publicCoverJob(job) }, 202);
    }));
    app.get(`${prefix}/jobs/:id`, wrap(async c => {
      const job = await readCoverJob(await owner(c, admin), (c.req.param("id") ?? ""), scope);
      if (!job) throw new CoverApiError(404, "封面任务不存在");
      return c.json({ job: await publicCoverJob(job) });
    }));
    app.get(`${prefix}/jobs/:id/image`, wrap(async c => {
      const job = await readCoverJob(await owner(c, admin), (c.req.param("id") ?? ""), scope);
      const key = c.req.query("raw") === "1" ? job?.rawKey : job?.imageKey;
      const image = key ? await readCoverObject(key) : null;
      if (!image) throw new CoverApiError(404, "封面图片不存在");
      return new Response(Buffer.from(image.body), { headers: { "Content-Type": image.contentType, "Cache-Control": "private, no-store" } });
    }));
    app.post(`${prefix}/jobs/:id/recompose`, wrap(async c => {
      const userId = await owner(c, admin);
      const job = await readCoverJob(userId, (c.req.param("id") ?? ""), scope);
      if (!job || !["completed", "failed", "uncertain"].includes(job.status) || !job.rawKey) throw new CoverApiError(400, "没有可用底图");
      if (job.restyle) throw new CoverApiError(400, "图生图封面已自带书名排版，不支持重新排版；请重新生成");
      const body = z.object({ title: z.string().trim().min(1).max(300), typography: Typography }).parse(await c.req.json());
      const raw = await readCoverObject(job.rawKey);
      if (!raw) throw new CoverApiError(404, "底图不存在");
      const bytes = await composeBrainstormPoster(raw.body, body.title, body.typography);
      const next = await saveRecomposedJob(userId, scope, job, body.title, body.typography, bytes);
      return c.json({ job: await publicCoverJob(next) });
    }));
    app.post(`${prefix}/jobs/:id/apply`, wrap(async c => {
      const userId = await owner(c, admin);
      const job = await readCoverJob(userId, (c.req.param("id") ?? ""), scope);
      if (!job || job.status !== "completed" || !job.imageKey) throw new CoverApiError(400, "封面尚未生成完成");
      if (admin) {
        const { cardId } = z.object({ cardId: z.string().regex(/^bs-[A-Za-z0-9_-]+$/) }).parse(await c.req.json());
        if (job.input.cardId !== cardId) throw new CoverApiError(409, "封面不属于这张脑洞卡，请选择对应封面");
        const url = `/api/v1/tianmo/brainstorm/cards/${cardId}/image?v=${job.id}`;
        const result = await queryStrict<{ id: string }>(
          "UPDATE tianmo_brainstorm_card SET image_url=$2 WHERE slug=$1 AND title=$3 AND status <> 'expired' RETURNING slug AS id", [cardId, url, job.input.title]);
        if (!result.length) throw new CoverApiError(409, "脑洞卡已移除或书名已变更，请按当前书名重新排版");
        return c.json({ url });
      }
      const { bookId } = z.object({ bookId: z.string().min(1).max(200) }).parse(await c.req.json());
      await coverBookMaterial(userId, bookId);
      await applyBookCover(userId, bookId, job);
      return c.json({ url: await coverUrl(job.imageKey) });
    }));
  }
}

/** The consumer waits for its own durable receipt; no new generation when polling. */
export async function createAutomaticBrainstormCover(root: string, input: CoverInput): Promise<string> {
  const config = await loadCoverConfig();
  if (!config || !config.autoEnabled) throw new Error("平台脑洞自动配图尚未启用");
  if (!config.platformOwnerId) throw new Error("平台封面服务身份尚未配置");
  const job = await createCoverJob({ root, ownerId: config.platformOwnerId, input, config, key: `brainstorm:${input.cardId}:${createHash("sha256").update(JSON.stringify([input.title,input.genre,input.synopsis])).digest("hex").slice(0,24)}`, platform: true });
  // 轮询有截止：任务卡死时不能让这个请求句柄永久挂起。
  const deadline = Date.now() + 5 * 60_000;
  for (;;) {
    const current = await readCoverJob(config.platformOwnerId, job.id, "platform");
    if (!current) throw new Error("脑洞封面任务记录丢失");
    if (current.status === "completed") return `/api/v1/tianmo/brainstorm/cards/${input.cardId}/image?v=${job.id}`;
    if (current.status === "failed" || current.status === "uncertain") throw new Error(current.error ?? "脑洞封面生成失败");
    if (Date.now() > deadline) throw new Error("脑洞封面生成超时，请稍后在封面页查看结果或重试");
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}
