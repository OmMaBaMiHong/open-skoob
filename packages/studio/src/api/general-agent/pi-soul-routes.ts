import { Hono, type Context } from "hono";
import { z } from "zod";
import { DEFAULT_SOUL_SEQUENCE, SoulBlockIdSchema, SoulBlockRollbackSchema, SoulBlockWriteSchema,
  SoulSequenceSchema, SoulSubjectRefSchema } from "@skoob/engine-contracts";
import { SoulBlockConflictError } from "@skoob/core";
import { GeneralAgentError, listAgentMedia, mergePreference, readPreference } from "@skoob/core/db";
import { identityOf } from "../auth-context.js";
import { isLocalService } from "../runtime-env.js";
import { transcribeLocalVoice } from "../local-voice-transcription.js";
import type { PiSoulRuntime } from "./pi-soul.js";

const base = "/api/v1/soul";
const selection = z.object({ subject: SoulSubjectRefSchema, sequenceId: z.string().min(1).optional(),
  version: z.number().int().positive().optional(), authorizeStageFour: z.boolean().optional() }).strict();

const companionSettings = z.object({
  skin: z.enum(["bluefish", "liang", "sam", "claude"]),
  portraitMode: z.enum(["character", "preset", "none"]).optional(),
  portraitMediaId: z.number().int().positive().nullable(),
  line: z.string(),
  voice: z.object({ assetId: z.string().min(1), version: z.number().int().positive(), title: z.string() }).strict().nullable(),
}).strict();
type CompanionSettings = z.infer<typeof companionSettings>;

export function createPiSoulRoutes(runtime: PiSoulRuntime) {
  const app = new Hono<{ Variables: { ownerId: string } }>();
  app.use(`${base}/*`, async (c, next) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录" } }, 401);
    c.set("ownerId", userId);
    return next();
  });
  app.onError((error, c) => {
    if (error instanceof SoulBlockConflictError) return c.json({ error: { code: error.code, message: error.message },
      subject: error.subject, blockId: error.blockId, draft: error.draft, latest: error.latest, proposedRevision: error.proposedRevision }, 409);
    if (error instanceof GeneralAgentError) return c.json({ error: { code: error.code, message: error.message } }, error.httpStatus as 400 | 403 | 404 | 409 | 503);
    if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: { code: "INVALID_INPUT", message: "请检查 Bot 设置后重试。" } }, 400);
    console.warn("[soul] request failed", error instanceof Error ? error.message : String(error));
    return c.json({ error: { code: "SOUL_UNAVAILABLE", message: "灵魂引擎暂时不可用，已保存的配置保留。" } }, 503);
  });
  app.get(`${base}/sequences`, async c => {
    const provider = runtime.engine.sequences;
    const [sequences, preferred] = await Promise.all([provider.list(), provider.resolve?.(DEFAULT_SOUL_SEQUENCE.id)]);
    return c.json({ editable: isLocalService() && Boolean(provider.saveVersion),
      sequences: preferred ? [preferred, ...sequences.filter(item => item.id !== preferred.id || item.version !== preferred.version)] : sequences });
  });
  app.post(`${base}/sequences`, async c => {
    const provider = runtime.engine.sequences;
    if (!isLocalService() || !provider.saveVersion) throw new GeneralAgentError("SOUL_SEQUENCE_HOST_MANAGED", "此序列由平台管理。", 403);
    const sequence = await provider.saveVersion(SoulSequenceSchema.parse(await c.req.json()));
    if (!sequence) throw new GeneralAgentError("SOUL_SEQUENCE_NOT_FOUND", "原序列版本不存在。", 404);
    return c.json(sequence, 201);
  });
  app.get(`${base}/preferences`, async c => c.json(await runtime.engine.preferences(c.get("ownerId"))));
  app.put(`${base}/preferences`, async c => c.json(await runtime.engine.savePreferences(c.get("ownerId"), await c.req.json())));
  app.post(`${base}/companion/transcriptions`, async c => {
    if (!isLocalService()) return c.notFound();
    const text = await transcribeLocalVoice(await c.req.arrayBuffer(), c.req.raw.signal);
    return c.json({ text });
  });
  app.get(`${base}/subjects/:id/companion`, async c => {
    const owner = c.get("ownerId");
    const bot = await runtime.engine.read(owner, c.req.param("id"));
    const saved = await readPreference<Record<string, CompanionSettings>>(owner, "companion");
    return c.json({ settings: saved[bot.id] ?? null, agentUid: bot.subject.namespace === "agent" ? bot.subject.uid : null });
  });
  app.put(`${base}/subjects/:id/companion`, async c => {
    const owner = c.get("ownerId");
    const bot = await runtime.engine.read(owner, c.req.param("id"));
    const settings = companionSettings.parse(await c.req.json());
    if (settings.portraitMediaId !== null && (bot.subject.namespace !== "agent" ||
      !(await listAgentMedia(bot.subject.uid)).some(media => media.id === settings.portraitMediaId && media.mediaType === "image" && media.objectKey))) {
      throw new GeneralAgentError("COMPANION_PORTRAIT_NOT_FOUND", "该角色图库中没有这张形象。", 404);
    }
    await mergePreference<Record<string, CompanionSettings>>(owner, "companion", { [bot.id]: settings });
    return c.json({ settings });
  });
  app.post(`${base}/subjects/assemble`, async c => {
    const { subject, ...choice } = selection.parse(await c.req.json());
    return c.json(await runtime.engine.assemble(c.get("ownerId"), subject, choice));
  });
  const blocks = `${base}/blocks/:namespace/:uid`;
  const subjectFromPath = (c: Context) => SoulSubjectRefSchema.parse({ namespace: c.req.param("namespace"), uid: c.req.param("uid") });
  app.get(blocks, async c => c.json(await runtime.engine.readBlocks(c.get("ownerId"), subjectFromPath(c))));
  app.put(`${blocks}/:blockId`, async c => c.json(await runtime.engine.writeBlock(c.get("ownerId"), subjectFromPath(c),
    SoulBlockIdSchema.parse(c.req.param("blockId")), SoulBlockWriteSchema.parse(await c.req.json()))));
  app.get(`${blocks}/:blockId/history`, async c => c.json(await runtime.engine.blockHistory(c.get("ownerId"), subjectFromPath(c),
    SoulBlockIdSchema.parse(c.req.param("blockId")))));
  app.post(`${blocks}/:blockId/rollback`, async c => c.json(await runtime.engine.rollbackBlock(c.get("ownerId"), subjectFromPath(c),
    SoulBlockIdSchema.parse(c.req.param("blockId")), SoulBlockRollbackSchema.parse(await c.req.json()))));
  app.get(`${base}/subjects/:id/books`, async c => {
    const { subject } = await runtime.engine.read(c.get("ownerId"), c.req.param("id"));
    return c.json({ bookIds: await runtime.allowedBooks(c.get("ownerId"), subject) });
  });
  app.put(`${base}/subjects/:id/books/:bookId`, async c => {
    const { bound } = z.object({ bound: z.boolean() }).strict().parse(await c.req.json());
    await runtime.setBook(c.get("ownerId"), c.req.param("id"), c.req.param("bookId"), bound);
    return c.json({ bound });
  });
  return app;
}
