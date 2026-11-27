import { Hono } from "hono";
import { z } from "zod";
import { SKILL_APPLICATION_SCENES, SKILL_CREATION_DOMAINS } from "@skoob/engine-contracts";
import { ProductionVoiceTemplateSchema, type ProductionVoiceTemplateDetail } from "@skoob/core";
import { ProductionVoiceTemplateError, saveProductionVoiceTemplate, readProductionVoiceTemplate, listProductionVoiceTemplates,
  setProductionVoiceTemplateVisibility, reviewProductionVoiceTemplate, listProductionVoiceTemplateVersions,
  setProductionVoiceTemplateDeleted, coverUrl } from "@skoob/core/db";
import { currentIdentity, isAdminRequest } from "./auth-context.js";
import { ApiError } from "./errors.js";
import { importVoice } from "./voicebox-import.js";
import { localVoiceAvailable, LOCAL_VOICE_SERVICE, LOCAL_VOICE_PROTOCOL, LOCAL_VOICE_MODEL, LOCAL_VOICES, speakLocalVoice } from "./local-voice.js";
import { QWEN_VOICE_IDS, QWEN_VOICE_MODEL, QWEN_VOICE_PROTOCOL, QWEN_VOICE_SERVICE, qwenVoiceAvailable, speakQwenVoice } from "./qwen-companion-voice.js";

const positive = z.number().int().positive();
const SaveSchema = z.object({ template: ProductionVoiceTemplateSchema, baseVersion: positive.optional(), changelog: z.string().optional() }).strict();
const QuerySchema = z.object({ scope: z.enum(["public", "mine", "trash"]).default("public"), search: z.string().optional(), language: z.string().optional(),
  creationDomain: z.enum(SKILL_CREATION_DOMAINS).optional(), applicationScene: z.enum(SKILL_APPLICATION_SCENES).optional(),
  cursor: z.string().regex(/^[1-9]\d*$/u).optional(), limit: z.coerce.number().int().positive().optional() });
function parse<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const result = schema.safeParse(raw);
  if (!result.success) throw new ApiError(400, "INVALID_VOICE_TEMPLATE", result.error.issues[0]?.message ?? "声音模板输入不合法。");
  return result.data;
}
function numeric(value: string) {
  if (!/^[1-9]\d{0,18}$/u.test(value) || BigInt(value) > 9223372036854775807n) throw new ApiError(400, "INVALID_VOICE_TEMPLATE_ID", "声音模板 ID 不合法。");
  return value;
}
function owner() { const identity = currentIdentity(); if (!identity.loggedIn || !identity.userId) throw new ApiError(401, "LOGIN_REQUIRED", "请先登录。"); return identity.userId; }
async function view(template: ProductionVoiceTemplateDetail) {
  return { ...template, speakable: Boolean(speechRenderer(template)?.available()),
    recordings: await Promise.all(template.recordings.map(async ({ objectKey, ...recording }) => ({ ...recording, url: await coverUrl(objectKey) }))) };
}
function speechRenderer(template: ProductionVoiceTemplateDetail) {
  for (const provider of template.providers) {
    if (provider.service === QWEN_VOICE_SERVICE && provider.protocol === QWEN_VOICE_PROTOCOL && provider.model === QWEN_VOICE_MODEL
      && QWEN_VOICE_IDS.some(voice => voice === provider.voiceId)) {
      return { voice: provider.voiceId, available: qwenVoiceAvailable, speak: speakQwenVoice };
    }
    if (provider.service === LOCAL_VOICE_SERVICE && provider.protocol === LOCAL_VOICE_PROTOCOL && provider.model === LOCAL_VOICE_MODEL
      && LOCAL_VOICES.some(voice => voice.id === provider.voiceId)) {
      return { voice: provider.voiceId, available: localVoiceAvailable, speak: speakLocalVoice };
    }
  }
}
export function registerProductionVoiceTemplateRoutes(parent: Hono) {
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof ApiError) return c.json({ error: { code: error.code, message: error.message } }, error.status as 400);
    if (error instanceof ProductionVoiceTemplateError) return c.json({ error: { code: error.code, message: error.message } }, error.code === "NOT_FOUND" ? 404 : error.code === "VERSION_CONFLICT" ? 409 : 400);
    throw error;
  });
  app.get("/api/v1/production-voice-templates", async c => {
    const query = parse(QuerySchema, c.req.query()), userId = query.scope === "public" ? currentIdentity().userId ?? null : owner();
    const page = await listProductionVoiceTemplates({ ...query, userId });
    return c.json({ ...page, items: await Promise.all(page.items.map(view)) });
  });
  app.post("/api/v1/production-voice-templates", async c => {
    const userId = owner(), body = parse(SaveSchema, await c.req.json().catch(() => null));
    return c.json({ template: await view(await saveProductionVoiceTemplate({ ...body, ownerId: userId,
      creatorName: currentIdentity().user?.displayName || currentIdentity().user?.username || "Creator" })) }, 201);
  });
  app.post("/api/v1/production-voice-templates/import", async c => {
    const userId = owner(), form = await c.req.formData().catch(() => null), file = form?.get("file");
    if (!(file instanceof File)) throw new ApiError(400, "VOICE_FILE_REQUIRED", "请选择 Voicebox 档案或参考录音。");
    const value = (key: string) => { const item = form?.get(key); return typeof item === "string" ? item : undefined; };
    return c.json({ template: await view(await importVoice(userId, currentIdentity().user?.displayName || currentIdentity().user?.username || "Creator",
      file, { name: value("name"), language: value("language"), transcript: value("transcript") })) }, 201);
  });
  app.post("/api/v1/production-voice-templates/:id/speech", async c => {
    const userId = owner();
    const body = parse(z.object({ version: positive, text: z.string().trim().min(1) }).strict(), await c.req.json().catch(() => null));
    const template = await readProductionVoiceTemplate(numeric(c.req.param("id")), body.version, userId);
    if (!template) throw new ApiError(404, "VOICE_TEMPLATE_NOT_FOUND", "声音模板不存在或无权读取。");
    const provider = speechRenderer(template);
    if (!provider) throw new ApiError(409, "VOICE_ENGINE_UNAVAILABLE", "这是参考录音，尚未关联可合成的音色。");
    const audio = await provider.speak(provider.voice, body.text, c.req.raw.signal);
    return new Response(new Uint8Array(audio), { headers: { "Content-Type": "audio/wav", "Cache-Control": "private, no-store" } });
  });
  app.get("/api/v1/production-voice-templates/:id/versions", async c => c.json({ versions: await listProductionVoiceTemplateVersions(numeric(c.req.param("id")), currentIdentity().userId ?? null) }));
  app.get("/api/v1/production-voice-templates/:id", async c => {
    const version = c.req.query("version") === undefined ? undefined : parse(z.coerce.number().int().positive(), c.req.query("version"));
    const template = await readProductionVoiceTemplate(numeric(c.req.param("id")), version, currentIdentity().userId ?? null);
    if (!template) throw new ApiError(404, "VOICE_TEMPLATE_NOT_FOUND", "声音模板不存在或无权读取。");
    return c.json({ template: await view(template) });
  });
  app.put("/api/v1/production-voice-templates/:id", async c => {
    const userId = owner(), body = parse(SaveSchema.extend({ baseVersion: positive }), await c.req.json().catch(() => null));
    return c.json({ template: await view(await saveProductionVoiceTemplate({ ...body, assetId: numeric(c.req.param("id")), ownerId: userId })) });
  });
  app.delete("/api/v1/production-voice-templates/:id", async c => {
    await setProductionVoiceTemplateDeleted(numeric(c.req.param("id")), owner(), true);
    return c.json({ ok: true });
  });
  app.post("/api/v1/production-voice-templates/:id/restore", async c => {
    await setProductionVoiceTemplateDeleted(numeric(c.req.param("id")), owner(), false);
    return c.json({ ok: true });
  });
  app.post("/api/v1/production-voice-templates/:id/visibility", async c => {
    const userId = owner(), body = parse(z.object({ version: positive, visibility: z.enum(["private", "unlisted", "public"]) }).strict(), await c.req.json().catch(() => null));
    return c.json({ template: await view(await setProductionVoiceTemplateVisibility(numeric(c.req.param("id")), userId, body.version, body.visibility)) });
  });
  app.post("/api/v1/production-voice-templates/:id/review", async c => {
    if (!await isAdminRequest(c)) throw new ApiError(403, "ADMIN_REQUIRED", "仅管理员可审核。");
    const body = parse(z.object({ version: positive, reviewStatus: z.enum(["approved", "rejected"]), reason: z.string().optional() }).strict(), await c.req.json().catch(() => null));
    return c.json({ template: await view(await reviewProductionVoiceTemplate(numeric(c.req.param("id")), body.version, body.reviewStatus, body.reason)) });
  });
  parent.route("/", app);
}
