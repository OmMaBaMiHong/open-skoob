import type { Context, Hono } from "hono";
import { randomUUID } from "node:crypto";
import {
  agentAccessGate, canEditResource,
} from "./resource-access.js";
import { identityOf } from "./auth-context.js";
import {
  createAgentMedia, deleteAgentMedia, indexAgentVoiceRecording, isSourceStoreEnabled, listAgentMedia,
  readAgentMediaOwner, readProductionMedia, readProductionVoiceTemplate, registerAgentMediaOriginal, setAgentMediaPrimary, setAgentProfileExtraKey, updateAgentMediaMetadata,
} from "@skoob/core/db";
import { AgentImageCreateSchema, AgentMediaIndexError, ProductionVoiceTemplateRefSchema, readAgentMediaLibrary, saveAgentMediaOriginal, recoverAgentMediaOriginal } from "@skoob/core";
import { ApiError } from "./errors.js";
import { createAgentImageJob, agentImageJobView, listAgentImageJobs, readAgentImageTask, observeAgentImageInBackground, cancelAgentImageJob } from "./agent-media-jobs.js";
import { productionImageProvider, ProductionImageProviderError, type ProductionImageProvider } from "./production-image-provider.js";

export interface AgentMediaRouteDeps {
  readonly imageProvider?: ProductionImageProvider;
}

function failure(c: Context, error: unknown): Response {
  if (error instanceof ApiError) return c.json({ error: { code: error.code, message: error.message } }, error.status as 400);
  if (error instanceof ProductionImageProviderError) return c.json({ error: { code: "AGENT_IMAGE_PROVIDER_ERROR", message: error.message } }, error.status && error.status < 500 ? 400 : 503);
  if (error instanceof AgentMediaIndexError) return c.json({ error: { code: "AGENT_MEDIA_INDEX_FAILED", message: "原件已保留，登记尚待恢复。", recoveryId: error.recoveryId } }, 503);
  const code = error instanceof Error ? error.message : String(error);
  if (code === "AGENT_NOT_FOUND" || code === "AGENT_MEDIA_NOT_FOUND" || code === "AGENT_MEDIA_RECOVERY_NOT_FOUND" || code === "AGENT_MEDIA_ORIGINAL_NOT_FOUND") {
    return c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "智能体或媒体不存在。" } }, 404);
  }
  if (code === "AGENT_MEDIA_NOT_IMAGE" || code === "AGENT_MEDIA_REFERENCE_INVALID") {
    return c.json({ error: { code, message: "媒体引用类型不适用于此操作。" } }, 400);
  }
  if (code === "AGENT_MEDIA_STORAGE_UNAVAILABLE") {
    return c.json({ error: { code, message: "对象存储暂不可用，媒体尚未登记。" } }, 503);
  }
  return c.json({ error: { code: "AGENT_MEDIA_FAILED", message: code } }, 500);
}

async function canEditAgent(c: Context, uid: string): Promise<boolean> {
  // Match the legacy cover route and the canonical Agent ACL exactly. Asset
  // slug/graph aliases are not proof of ownership of this Agent UID.
  return canEditResource(c, "agent", uid);
}

function metadata(input: Record<string, unknown>) {
  const value = (key: string) => typeof input[key] === "string" ? String(input[key]).trim() : "";
  return { view: value("view"), purpose: value("purpose"), source: value("source") || "upload" };
}

export function registerAgentMediaRoutes(app: Hono, deps: AgentMediaRouteDeps = {}): void {
  app.get("/api/v1/agents/:uid/media", async c => {
    const uid = c.req.param("uid");
    const denied = await agentAccessGate(c, uid);
    if (denied) return denied;
    try {
      const library = await readAgentMediaLibrary(uid, (await identityOf(c)).userId ?? null);
      return library ? c.json(library) : c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "智能体不存在。" } }, 404);
    } catch (error) { return failure(c, error); }
  });

  app.put("/api/v1/agents/:uid/media/default-voice", async c => {
    const uid = c.req.param("uid");
    if (!await canEditAgent(c, uid)) return c.json({ error: { code: "FORBIDDEN", message: "无权修改该角色的默认音色。" } }, 403);
    const selection = ProductionVoiceTemplateRefSchema.nullable().safeParse(await c.req.json().catch(() => undefined));
    if (!selection.success) return c.json({ error: { code: "INVALID_INPUT", message: "请选择音色库中的音色版本。" } }, 400);
    try {
      const voice = selection.data;
      const template = voice && await readProductionVoiceTemplate(voice.assetId, voice.version, (await identityOf(c)).userId ?? null);
      if (voice && !template) return c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "该音色版本不存在或无权读取。" } }, 404);
      const defaultVoice = template ? { assetId: template.assetId, version: template.version, title: template.title } : null;
      await setAgentProfileExtraKey(uid, "productionDefaultVoice", defaultVoice ? { assetId: defaultVoice.assetId, version: defaultVoice.version } : null);
      return c.json({ defaultVoice });
    } catch (error) { return failure(c, error); }
  });

  /** Upload a source file without thumbnail conversion, or register a voice ref. */
  app.post("/api/v1/agents/:uid/media", async c => {
    const uid = c.req.param("uid");
    if (!await canEditAgent(c, uid)) return c.json({ error: { code: "FORBIDDEN", message: "无权修改该智能体媒体。" } }, 403);
    const owner = await readAgentMediaOwner(uid);
    if (!owner) return c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "智能体不存在。" } }, 404);
    const identity = await identityOf(c);
    const contentType = c.req.header("content-type") ?? "";
    try {
      if (contentType.toLowerCase().includes("application/json")) {
        const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
        const voiceRef = typeof body?.voiceRef === "string" ? body.voiceRef.trim() : "";
        if (!voiceRef) return c.json({ error: { code: "VOICE_REFERENCE_REQUIRED", message: "请提供音色引用。" } }, 400);
        const row = await createAgentMedia({ agentUid: uid, mediaType: "voice", voiceRef,
          ...metadata(body ?? {}), createdByUserId: identity.userId });
        const library = await readAgentMediaLibrary(uid);
        return c.json({ media: library?.media.find(item => item.id === row.id) ?? row }, 201);
      }

      const form = await c.req.formData();
      const file = form.get("file");
      if (!(file instanceof File)) return c.json({ error: { code: "NO_FILE", message: "请在 file 字段上传媒体原件。" } }, 400);
      if (!isSourceStoreEnabled()) throw new Error("AGENT_MEDIA_STORAGE_UNAVAILABLE");
      const bytes = new Uint8Array(await file.arrayBuffer());
      const fields = Object.fromEntries(["view", "purpose", "source"].map(name => [name, form.get(name)]));
      const saved = await saveAgentMediaOriginal({
        agentUid: uid, body: bytes, mediaType: file.type.split("/")[0] || "file",
        contentType: file.type || "application/octet-stream", source: metadata(fields).source,
        view: metadata(fields).view, purpose: metadata(fields).purpose,
        fileName: file.name, createdByUserId: identity.userId,
      });
      if (saved.media.mediaType === "audio" && owner.ownerUserId) {
        await indexAgentVoiceRecording({ ownerId: owner.ownerUserId, agentUid: uid, mediaId: saved.media.id, name: owner.name })
          .catch(error => console.warn("[agent-media] voice catalog", error instanceof Error ? error.message : error));
      }
      const library = await readAgentMediaLibrary(uid);
      return c.json({ media: library?.media.find(item => item.id === saved.media.id) ?? saved.media }, 201);
    } catch (error) { return failure(c, error); }
  });

  app.post("/api/v1/agents/:uid/media/recover",async c=>{
    const uid=c.req.param("uid");
    if(!await canEditAgent(c,uid))return c.json({error:{code:"FORBIDDEN",message:"无权恢复该智能体媒体。"}},403);
    const body=await c.req.json().catch(()=>null) as {recoveryId?:unknown}|null;
    const recoveryId=typeof body?.recoveryId==="string"?body.recoveryId:"";
    try{
      const row=await recoverAgentMediaOriginal(uid,recoveryId);
      const library=await readAgentMediaLibrary(uid);
      return c.json({media:library?.media.find(item=>item.id===row.id)??row});
    }catch(error){return failure(c,error);}
  });

  app.post("/api/v1/agents/:uid/media/generate", async c => {
    const uid = c.req.param("uid");
    if (!await canEditAgent(c, uid)) return c.json({ error: { code: "FORBIDDEN", message: "无权为该智能体生成媒体。" } }, 403);
    const owner = await readAgentMediaOwner(uid);
    if (!owner) return c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "智能体不存在。" } }, 404);
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) return c.json({ error: { code: "PROMPT_REQUIRED", message: "请提供本次明确的生图指令。" } }, 400);
    if (!isSourceStoreEnabled()) return c.json({ error: { code: "AGENT_MEDIA_STORAGE_UNAVAILABLE", message: "对象存储暂不可用，暂时不能保存生成原件。" } }, 503);
    const identity = await identityOf(c);
    try {
      const fields = metadata(body ?? {});
      const parsed = AgentImageCreateSchema.safeParse({prompt,size:typeof body?.size === "string" && body.size.trim() ? body.size.trim() : "1024x1024",
        clientRequestId:typeof body?.clientRequestId === "string" && body.clientRequestId.trim() ? body.clientRequestId.trim() : randomUUID(),
        view:fields.view,purpose:fields.purpose,location:"cloud",
        ...(typeof body?.service === "string" && body.service.trim()?{service:body.service.trim()}:{}),
        ...(typeof body?.model === "string" && body.model.trim()?{model:body.model.trim()}:{}),
        ...(body?.reference?{reference:body.reference}:{}),...(body?.parameters?{parameters:body.parameters}:{})});
      if (!parsed.success) return c.json({error:{code:"AGENT_IMAGE_INPUT_INVALID",message:"图片参数或参考素材不合法。"}},400);
      if (!identity.userId) return c.json({error:{code:"LOGIN_REQUIRED",message:"请先登录。"}},401);
      const task = await createAgentImageJob(identity.userId,uid,parsed.data,deps.imageProvider??productionImageProvider);
      return c.json({job:await agentImageJobView(task),prompt},202);
    } catch (error) { return failure(c, error); }
  });

  app.get("/api/v1/agents/:uid/media/image-jobs",async c=>{
    const uid = c.req.param("uid");
    if (!await canEditAgent(c,uid)) return c.json({error:{code:"FORBIDDEN",message:"无权查看该智能体的生成任务。"}},403);
    const identity = await identityOf(c);
    if (!identity.userId) return c.json({error:{code:"LOGIN_REQUIRED",message:"请先登录。"}},401);
    try {
      const limit = c.req.query("limit") === undefined ? 50 : Number(c.req.query("limit"));
      const before = c.req.query("cursor");
      if (!Number.isSafeInteger(limit) || limit < 1 || (before && !/^[1-9]\d*$/u.test(before))) return c.json({error:{code:"INVALID_PAGE",message:"分页参数不合法。"}},400);
      const jobs = await listAgentImageJobs(identity.userId,uid,{limit:limit+1,...(before?{before}:{})});
      return c.json({jobs:jobs.slice(0,limit),nextCursor:jobs.length>limit?jobs[limit-1]!.id:null});
    } catch(error) { return failure(c,error); }
  });
  app.get("/api/v1/agents/:uid/media/image-jobs/:jobId",async c=>{
    const uid = c.req.param("uid"),id = c.req.param("jobId");
    if (!await canEditAgent(c,uid)) return c.json({error:{code:"FORBIDDEN",message:"无权查看该智能体的生成任务。"}},403);
    const identity = await identityOf(c);
    if (!identity.userId) return c.json({error:{code:"LOGIN_REQUIRED",message:"请先登录。"}},401);
    try {
      const task = /^[1-9]\d*$/u.test(id) ? await readAgentImageTask(identity.userId,uid,id) : null;
      if (!task) return c.json({error:{code:"RESOURCE_NOT_FOUND",message:"图片任务不存在或无权访问。"}},404);
      if (!["completed","failed","cancelled"].includes(task.status)) observeAgentImageInBackground(identity.userId,uid,id,deps.imageProvider??productionImageProvider);
      return c.json({job:await agentImageJobView(task)});
    } catch(error) { return failure(c,error); }
  });
  app.post("/api/v1/agents/:uid/media/image-jobs/:jobId/cancel",async c=>{
    const uid = c.req.param("uid"),id = c.req.param("jobId");
    if (!await canEditAgent(c,uid)) return c.json({error:{code:"FORBIDDEN",message:"无权停止该智能体的生成任务。"}},403);
    const identity = await identityOf(c);
    if (!identity.userId) return c.json({error:{code:"LOGIN_REQUIRED",message:"请先登录。"}},401);
    try {
      const task = /^[1-9]\d*$/u.test(id) ? await cancelAgentImageJob(identity.userId,uid,id) : null;
      if (!task) return c.json({error:{code:"RESOURCE_NOT_FOUND",message:"图片任务不存在或无权访问。"}},404);
      return c.json({job:await agentImageJobView(task)},202);
    } catch(error) { return failure(c,error); }
  });

  app.put("/api/v1/agents/:uid/media/:mediaId/primary", async c => {
    const uid = c.req.param("uid");
    if (!await canEditAgent(c, uid)) return c.json({ error: { code: "FORBIDDEN", message: "无权修改该智能体主形象。" } }, 403);
    const rawId = c.req.param("mediaId");
    if (!/^[1-9]\d*$/.test(rawId)) return c.json({ error: { code: "AGENT_MEDIA_NOT_FOUND", message: "媒体不存在。" } }, 404);
    try {
      const result = await setAgentMediaPrimary(uid, Number(rawId));
      const library = await readAgentMediaLibrary(uid);
      return c.json({ ok: true, primaryMediaId: result.media.id, media: library?.media.find(item => item.id === result.media.id) ?? null });
    } catch (error) { return failure(c, error); }
  });

  app.patch("/api/v1/agents/:uid/media/:mediaId", async c => {
    const uid = c.req.param("uid");
    if (!await canEditAgent(c, uid)) return c.json({ error: { code: "FORBIDDEN", message: "无权编辑该智能体媒体。" } }, 403);
    const rawId = c.req.param("mediaId");
    if (!/^[1-9]\d*$/.test(rawId)) return c.json({ error: { code: "AGENT_MEDIA_NOT_FOUND", message: "媒体不存在。" } }, 404);
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || (typeof body.view !== "string" && typeof body.purpose !== "string")) {
      return c.json({ error: { code: "INVALID_INPUT", message: "请提供要修改的视角或用途。" } }, 400);
    }
    try {
      const updated = await updateAgentMediaMetadata(uid, Number(rawId), {
        ...(typeof body.view === "string" ? { view: body.view } : {}),
        ...(typeof body.purpose === "string" ? { purpose: body.purpose } : {}),
      });
      const library = await readAgentMediaLibrary(uid);
      return c.json({ media: library?.media.find(item => item.id === updated.id) ?? updated });
    } catch (error) { return failure(c, error); }
  });

  app.delete("/api/v1/agents/:uid/media/:mediaId", async c => {
    const uid = c.req.param("uid");
    if (!await canEditAgent(c, uid)) return c.json({ error: { code: "FORBIDDEN", message: "无权删除该智能体媒体。" } }, 403);
    const rawId = c.req.param("mediaId");
    if (!/^[1-9]\d*$/.test(rawId)) return c.json({ error: { code: "AGENT_MEDIA_NOT_FOUND", message: "媒体不存在。" } }, 404);
    try {
      const result = await deleteAgentMedia(uid, Number(rawId));
      const library = await readAgentMediaLibrary(uid);
      return c.json({ ok: true, deletedId: result.deleted.id, primaryMediaId: library?.primaryMediaId ?? null });
    } catch (error) { return failure(c, error); }
  });

  /** Adopt or replace an Agent gallery photo/video directly from the user's owned material library or another accessible Agent gallery. */
  app.post("/api/v1/agents/:uid/media/from-library", async c => {
    const uid = c.req.param("uid");
    if (!await canEditAgent(c, uid)) return c.json({ error: { code: "FORBIDDEN", message: "无权修改该智能体媒体。" } }, 403);
    const owner = await readAgentMediaOwner(uid);
    if (!owner) return c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "智能体不存在。" } }, 404);
    const identity = await identityOf(c);
    if (!identity.userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    const sourceKind = body?.sourceKind;
    const mediaId = Number(body?.mediaId);
    if ((sourceKind !== "production_media" && sourceKind !== "agent_media") || !Number.isSafeInteger(mediaId) || mediaId <= 0) {
      return c.json({ error: { code: "INVALID_INPUT", message: "请选择素材库中的有效媒体。" } }, 400);
    }
    const replaceMediaId = body?.replaceMediaId !== undefined && body?.replaceMediaId !== null ? Number(body.replaceMediaId) : null;
    if (replaceMediaId !== null && (!Number.isSafeInteger(replaceMediaId) || replaceMediaId <= 0)) {
      return c.json({ error: { code: "INVALID_INPUT", message: "待替换媒体 ID 不合法。" } }, 400);
    }
    try {
      let sourceMedia: { objectKey: string; mediaType: string; contentType: string; fileName: string; byteSize: number | null; view: string; purpose: string } | null = null;
      if (sourceKind === "production_media") {
        const projectId = typeof body?.projectId === "string" ? body.projectId.trim() : "";
        if (!projectId) return c.json({ error: { code: "INVALID_INPUT", message: "缺少来源工程 ID。" } }, 400);
        const found = await readProductionMedia(identity.userId, projectId, mediaId);
        if (!found || !found.objectKey) return c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "素材不存在或无权访问。" } }, 404);
        sourceMedia = { objectKey: found.objectKey, mediaType: found.mediaType, contentType: found.contentType, fileName: found.fileName, byteSize: found.byteSize, view: found.view, purpose: found.purpose };
      } else {
        const sourceAgentUid = typeof body?.sourceAgentUid === "string" ? body.sourceAgentUid.trim() : "";
        if (!sourceAgentUid) return c.json({ error: { code: "INVALID_INPUT", message: "缺少来源角色 UID。" } }, 400);
        const denied = await agentAccessGate(c, sourceAgentUid);
        if (denied) return denied;
        const found = (await listAgentMedia(sourceAgentUid)).find(item => item.id === mediaId);
        if (!found || !found.objectKey) return c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "来源角色媒体不存在。" } }, 404);
        sourceMedia = { objectKey: found.objectKey, mediaType: found.mediaType, contentType: found.contentType, fileName: found.fileName, byteSize: found.byteSize, view: found.view, purpose: found.purpose };
      }
      if (!["image", "video"].includes(sourceMedia.mediaType)) {
        return c.json({ error: { code: "AGENT_MEDIA_NOT_IMAGE", message: "请选择图片或视频作为角色形象素材。" } }, 400);
      }
      const existingBefore = replaceMediaId !== null ? (await listAgentMedia(uid)).find(item => item.id === replaceMediaId) : null;
      const wasPrimary = Boolean(existingBefore?.objectKey && existingBefore.objectKey === owner.coverKey);
      const fields = metadata(body ?? {});
      const saved = await registerAgentMediaOriginal({
        agentUid: uid, objectKey: sourceMedia.objectKey, mediaType: sourceMedia.mediaType,
        contentType: sourceMedia.contentType, fileName: sourceMedia.fileName, byteSize: sourceMedia.byteSize,
        view: fields.view || existingBefore?.view || sourceMedia.view || "正面",
        purpose: fields.purpose || existingBefore?.purpose || sourceMedia.purpose || "角色定妆",
        source: "library-adopt", createdByUserId: identity.userId,
      });
      if ((body?.setPrimary === true || wasPrimary) && saved.mediaType === "image") {
        await setAgentMediaPrimary(uid, saved.id);
      }
      if (replaceMediaId !== null && replaceMediaId !== saved.id) {
        await deleteAgentMedia(uid, replaceMediaId).catch(() => undefined);
      }
      const library = await readAgentMediaLibrary(uid);
      return c.json({ media: library?.media.find(item => item.id === saved.id) ?? saved, primaryMediaId: library?.primaryMediaId ?? null }, 201);
    } catch (error) { return failure(c, error); }
  });
}
