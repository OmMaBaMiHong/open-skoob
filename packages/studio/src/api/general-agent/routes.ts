import type { GeneralEventRelay } from "./event-relay.js";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { DocumentError, WorkflowVersionConflictError, GENERAL_ATTACHMENT_MAX_BYTES, type GeneralAttachmentService, type GeneralArtifactService } from "@skoob/core";
import { AgentInteractionBindingSchema, AgentInteractionCommandSchema, type AgentInteractionBinding, AgentMessageInputSchema, type AgentMessageInput, type PublicEvent } from "@skoob/core/general-agent";
import { GeneralAgentError, type GeneralAgentStore, type SkillLoader, type WorkTeamStore } from "@skoob/core/db";
import { identityOf, requireFeature } from "../auth-context.js";
import type { GeneralPreviewService } from "./preview-service.js";
import { readAgentInteraction, executeAgentInteraction, type AgentInteractionPorts } from "./interaction.js";
import { ApiError } from "../errors.js";
import { workTeamTaskView } from "./work-team-view.js";

const base = "/api/v1/general-agent";
const Id = z.string().min(1).max(256);
const Encoding = z.enum(["utf-8", "utf-16le", "utf-16be", "gb18030"]);
export interface GeneralAgentRouteDependencies {
  store: GeneralAgentStore;
  submitMessage?: (ownerId: string, input: AgentMessageInput) => ReturnType<GeneralAgentStore["submitMessage"]>;
  workTeams?: WorkTeamStore;
  events?: GeneralEventRelay;
  attachments: GeneralAttachmentService;
  artifacts?: GeneralArtifactService;
  previews?: GeneralPreviewService;
  skills?: Pick<SkillLoader, "catalog">;
  conversation?: (ownerId: string, sourceId: string) => Promise<unknown>;
  interactions?: AgentInteractionPorts;
  theaterConversation?: (ownerId: string, bookId: string, sessionUid: string) => Promise<{sessionId: string}>;
  prepareConversation?: (ownerId: string, binding: AgentInteractionBinding, preferredSessionId?: string) => Promise<string | undefined>;
  authorizeDomainInput?: (ownerId: string, input: AgentMessageInput) => Promise<boolean>;
  prepareSession?: (ownerId: string, sessionId: string) => Promise<void>;
  /** 能力引用召唤闸（流派/模板要会员、自有模板豁免），由 server 注入以复用资产归属判定。 */
  summonGate?: (context: Context, refs: ReadonlyArray<{ kind: string; id: string }>) => Promise<Response | null>;
  notify: () => void;
  identify?: (context: Context) => Promise<{ userId: string | null }>;
}
export function createGeneralAgentRoutes(deps: GeneralAgentRouteDependencies) {
  const app = new Hono<{ Variables: { ownerId: string } }>();
  app.use(`${base}/*`, async (c, next) => {
    const identity = await (deps.identify ?? identityOf)(c);
    if (!identity.userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录" } }, 401);
    c.set("ownerId", identity.userId);
    return next();
  });
  app.use(`${base}/*`, bodyLimit({ maxSize: GENERAL_ATTACHMENT_MAX_BYTES,
    onError: c => c.json({ error: { code: "RESOURCE_LIMIT", message: "文件超过 80 MiB 上传限制" } }, 413) }));
  app.onError((error, c) => {
    if (error instanceof ApiError) return c.json({ error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } }, error.status as 400 | 403 | 404 | 409 | 413 | 503);
    if (error instanceof WorkflowVersionConflictError) return c.json({ error: { code: "INTERACTION_CONFLICT", message: "任务进度已变化，请刷新后重试，已有内容保留" } }, 409);
    if (error instanceof GeneralAgentError) return c.json({ error: { code: error.code, message: error.message } }, error.httpStatus as 400 | 403 | 404 | 409 | 413 | 503);
    if (error instanceof DocumentError) return c.json({ error: { code: error.code, message: error.message } }, error.code === "RESOURCE_LIMIT" ? 413 : 400);
    if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof URIError) return c.json({ error: { code: "INVALID_INPUT", message: "输入格式不正确，请检查后重试" } }, 400);
    return c.json({ error: { code: "GENERAL_AGENT_UNAVAILABLE", message: "服务暂时不可用，已保存的内容仍然保留" } }, 503);
  });
  app.get(`${base}/sessions`, async c => {
    const limit = z.coerce.number().int().min(1).max(50).parse(c.req.query("limit") ?? 30);
    return c.json(await deps.store.listSessions(c.get("ownerId"), limit, c.req.query("cursor")));
  });
  app.post(`${base}/sessions`, async c => {
    const body = z.object({ clientRequestId: Id }).strict().parse(await c.req.json());
    return c.json(await deps.store.createSession(c.get("ownerId"), body.clientRequestId), 201);
  });
  app.post(`${base}/sessions/:sessionId/adopt`, async c => {
    if (!deps.prepareSession) throw new GeneralAgentError("SESSION_ADOPTION_UNAVAILABLE", "会话接续暂不可用，请稍后重试，原记录保留", 503);
    const sessionId=Id.parse(c.req.param("sessionId"));
    await deps.prepareSession(c.get("ownerId"),sessionId);
    return c.json({sessionId});
  });
  const interactionBinding = (c: Context) => AgentInteractionBindingSchema.parse({ kind: c.req.param("kind"), id: c.req.param("id") });
  app.get(`${base}/interactions/:kind/:id`, async c => c.json(await readAgentInteraction(deps.interactions, c.get("ownerId"), interactionBinding(c))));
  app.post(`${base}/interactions/:kind/:id/conversation`, async c => {
    const binding = interactionBinding(c), body = z.object({ sessionId: Id.optional() }).strict().parse(await c.req.json());
    await readAgentInteraction(deps.interactions, c.get("ownerId"), binding);
    const prepared = await deps.prepareConversation?.(c.get("ownerId"), binding, body.sessionId);
    return c.json(await deps.store.openInteraction(c.get("ownerId"), binding, prepared ?? body.sessionId));
  });
  app.post(`${base}/interactions/:kind/:id/actions`, async c => {
    const binding = interactionBinding(c), command = AgentInteractionCommandSchema.parse(await c.req.json());
    if (command.binding.kind !== binding.kind || command.binding.id !== binding.id) throw new GeneralAgentError("INTERACTION_MISMATCH", "作品参数不一致", 400);
    return c.json(await executeAgentInteraction(deps.interactions, c.get("ownerId"), command));
  });
  app.post(`${base}/theater/:bookId/:sessionUid/conversation`, async c => {
    if (!deps.theaterConversation) throw new GeneralAgentError("CAPABILITY_UNAVAILABLE", "剧场对话暂不可用", 503);
    return c.json(await deps.theaterConversation(c.get("ownerId"), Id.parse(c.req.param("bookId")), Id.parse(c.req.param("sessionUid"))));
  });
  app.post(`${base}/sources/:sourceId/conversation`, async c => {
    if (!deps.conversation) throw new GeneralAgentError("CAPABILITY_UNAVAILABLE", "拆书对话暂不可用", 503);
    return c.json(await deps.conversation(c.get("ownerId"), Id.parse(c.req.param("sourceId"))));
  });
  app.get(`${base}/skills`, async c => {
    if (!deps.skills) throw new GeneralAgentError("SKILLS_UNAVAILABLE", "技能目录暂不可用", 503);
    const skills = (await deps.skills.catalog(c.get("ownerId"))).filter(skill => skill.catalogGroup === "strategist" || skill.enabled !== false);
    return c.json({ skills: skills.map(skill => ({ assetId: skill.assetId, id: skill.id, title: skill.title,
      description: skill.description ?? "", catalogGroup: skill.catalogGroup, version: Number(skill.version), creatorName: skill.creatorName ?? "", subtype: skill.subtype })) });
  });
  app.post(`${base}/sessions/:sessionId/messages`, async c => {
    const body = AgentMessageInputSchema.parse(await c.req.json());
    if (body.sessionId !== c.req.param("sessionId")) throw new GeneralAgentError("SESSION_MISMATCH", "会话参数不一致", 400);
    if (body.creationStrategy === "simulate" && !await deps.authorizeDomainInput?.(c.get("ownerId"), body)) {
      const denied = await requireFeature(c, "novel.simulate");
      if (denied) return denied;
    }
    const refs = Array.isArray(body?.capabilityRefs)
      ? body.capabilityRefs.filter((ref: unknown): ref is { kind: string; id: string } => Boolean(ref) && typeof ref === "object")
      : [];
    if (refs.length && deps.summonGate) {
      const denied = await deps.summonGate(c, refs);
      if (denied) return denied;
    }
    if (deps.submitMessage) return c.json(await deps.submitMessage(c.get("ownerId"), body), 202);
    const receipt = await deps.store.submitMessage(c.get("ownerId"), body);
    deps.notify();
    return c.json(receipt, 202);
  });
  app.get(`${base}/sessions/:sessionId`, async c => {
    const owner = c.get("ownerId");
    const sessionId = c.req.param("sessionId");
    const before = c.req.query("beforeRun");
    const snapshot = await deps.store.readSnapshot(owner, sessionId, true, before === undefined ? undefined : z.coerce.number().int().positive().parse(before));
    return c.json({ sessionId, sessionKind: snapshot.sessionKind, bindings: snapshot.bindings, cursor: snapshot.cursor,
      projected: snapshot.projected, historyCursor: snapshot.historyCursor,
      messages: snapshot.messages, events: snapshot.events,
      runs: snapshot.runs.map(run => ({ id: run.id, status: run.status, summary: run.summary, revision: run.revision, cancelRequested: run.cancelRequested })),
      artifacts: snapshot.artifacts.map(artifact => ({ id: artifact.id, revision: artifact.revision, kind: artifact.kind, title: artifact.title })),
      attachments: await deps.attachments.list(owner, sessionId),
    });
  });
  app.get(`${base}/sessions/:sessionId/work-team`, async c => {
    const ownerId = c.get("ownerId"), sessionId = Id.parse(c.req.param("sessionId"));
    await deps.store.sessionProtocol(ownerId, sessionId);
    if (!deps.workTeams) return c.json({ teams: [] });
    const teams = await deps.workTeams.listTeams(ownerId, sessionId);
    return c.json({ teams: await Promise.all(teams.map(async team => {
      const [tasks, messages] = await Promise.all([deps.workTeams!.listTasks(ownerId, team.id), deps.workTeams!.listMessages(ownerId, team.id)]);
      return { ...team, tasks: tasks.map(workTeamTaskView), messages };
    })) });
  });
  app.get(`${base}/sessions/:sessionId/runs/:runId/tools/:callId`, async c => {
    return c.json(await deps.store.readToolReceipt(c.get("ownerId"), Id.parse(c.req.param("sessionId")), Id.parse(c.req.param("runId")), Id.parse(c.req.param("callId"))));
  });
  app.get(`${base}/sessions/:sessionId/events`, async c => {
    const owner = c.get("ownerId"), sessionId = c.req.param("sessionId");
    const raw = c.req.header("Last-Event-ID") ?? c.req.query("after") ?? "0";
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new GeneralAgentError("INVALID_CURSOR", "事件位置无效", 400);
    let cursor = Number(raw);
    // Check ownership before opening the stream so denial has an ordinary HTTP status.
    await deps.store.readEvents(owner, sessionId, cursor, 1);
    c.header("Cache-Control", "no-store");
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async stream => {
      const lifetime = new AbortController();
      stream.onAbort(() => lifetime.abort());
      const subscription = await deps.events?.subscribe(owner, sessionId);
      try {
        let more = false;
        while (!stream.aborted) {
          const replay = subscription?.takeReplay() ?? true;
          const events: PublicEvent[] = replay || more ? await deps.store.readEvents(owner, sessionId, cursor) : [];
          more = events.length === 500;
          for (const event of events) {
            await stream.writeSSE({ id: String(event.seq), event: event.type, data: JSON.stringify(event) });
            cursor = event.seq;
          }
          if (subscription?.takeAttachments()) await stream.writeSSE({ event: "attachments", data: JSON.stringify({
            sessionId, attachments: await deps.attachments.list(owner, sessionId),
          }) });
          for (const live of subscription?.takeLiveEvents() ?? []) {
            await stream.writeSSE({ event: "live", data: JSON.stringify({ sessionId, live }) });
          }
          if (more) continue;
          await stream.writeSSE({ event: "heartbeat", data: JSON.stringify({ cursor }) });
          if (subscription) await subscription.wait(lifetime.signal);
          else await stream.sleep(30_000);
        }
      } finally { lifetime.abort(); subscription?.close(); }
    });
  });

  app.post(`${base}/sessions/:sessionId/attachments`, async c => {
    const filename = decodeURIComponent(c.req.header("X-File-Name") ?? "");
    const clientUploadId = Id.parse(c.req.header("X-Upload-Id"));
    const encoding = c.req.header("X-File-Encoding") ? Encoding.parse(c.req.header("X-File-Encoding")) : undefined;
    const body = c.req.raw.body;
    if (!body) throw new DocumentError("EMPTY_FILE", "文件为空");
    async function* chunks() {
      const reader = body!.getReader();
      try {
        while (true) { const chunk = await reader.read(); if (chunk.done) break; yield chunk.value; }
      } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
    }
    const attachment = await deps.attachments.upload(c.get("ownerId"), c.req.param("sessionId"), { filename, clientUploadId, encoding, stream: chunks() });
    deps.notify();
    return c.json({ attachment }, 202);
  });
  app.get(`${base}/sessions/:sessionId/attachments`, async c => {
    return c.json({ attachments: await deps.attachments.list(c.get("ownerId"), c.req.param("sessionId")) });
  });
  app.post(`${base}/sessions/:sessionId/attachments/:attachmentId/retry`, async c => {
    const body = z.object({ revision: z.number().int().positive(), encoding: Encoding.optional() }).strict().parse(await c.req.json());
    const attachment = await deps.attachments.parse(c.get("ownerId"), c.req.param("sessionId"), c.req.param("attachmentId"), body.revision, body.encoding);
    deps.notify();
    return c.json({ attachment }, attachment.status === "ready" ? 200 : 202);
  });
  app.get(`${base}/sessions/:sessionId/attachments/:attachmentId/original`, async c => {
    const revision = z.coerce.number().int().positive().parse(c.req.query("revision"));
    const result = await deps.attachments.original(c.get("ownerId"), c.req.param("sessionId"), c.req.param("attachmentId"), revision);
    return new Response(new Uint8Array(result.bytes), { headers: {
      "Content-Type": result.attachment.mimeType, "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(result.attachment.filename),
      "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store",
    } });
  });
  app.post(`${base}/runs/:runId/cancel`, async c => {
    const status = await deps.store.requestCancel(c.get("ownerId"), c.req.param("runId"));
    deps.notify();
    return c.json({ status });
  });
  app.get(`${base}/sessions/:sessionId/artifacts/:artifactId/content`, async c => {
    if (!deps.artifacts) throw new GeneralAgentError("ARTIFACT_CONTENT_UNAVAILABLE", "产物内容服务尚未就绪", 503);
    const revision = z.coerce.number().int().positive().parse(c.req.query("revision"));
    const content = await deps.artifacts.read(c.get("ownerId"), c.req.param("sessionId"), c.req.param("artifactId"), revision);
    const inline = c.req.query("download") !== "1" && ["image/png", "image/jpeg", "image/webp", "text/plain", "text/markdown"].includes(content.mimeType);
    return new Response(new Uint8Array(content.bytes), { headers: { "Content-Type": content.mimeType,
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(content.filename)}`,
      "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store", "Content-Security-Policy": "default-src 'none'; sandbox" } });
  });
  app.post(`${base}/sessions/:sessionId/artifacts/:artifactId/preview`, async c => {
    if (!deps.previews) throw new GeneralAgentError("PREVIEW_UNAVAILABLE", "交互预览服务尚未配置，仍可下载产物", 503);
    const body = z.object({ revision: z.number().int().positive() }).strict().parse(await c.req.json());
    return c.json(await deps.previews.create(c.get("ownerId"), c.req.param("sessionId"), c.req.param("artifactId"), body.revision), 201);
  });
  app.delete(`${base}/sessions/:sessionId/previews/:previewId`, async c => {
    if (!deps.previews) throw new GeneralAgentError("PREVIEW_UNAVAILABLE", "交互预览服务尚未配置", 503);
    await deps.previews.revoke(c.get("ownerId"), c.req.param("sessionId"), c.req.param("previewId"));
    return c.json({ status: "closed" });
  });
  app.get(`${base}/sessions/:sessionId/services/:serviceId`, async c => {
    if (!deps.previews?.running) throw new GeneralAgentError("PREVIEW_UNAVAILABLE", "网页服务预览尚未配置", 503);
    return c.json(await deps.previews.running.describe({ ownerId: c.get("ownerId"), sessionId: c.req.param("sessionId") }, c.req.param("serviceId")));
  });
  app.post(`${base}/sessions/:sessionId/services/:serviceId/stop`, async c => {
    if (!deps.previews?.running) throw new GeneralAgentError("PREVIEW_UNAVAILABLE", "网页服务预览尚未配置", 503);
    z.object({}).strict().parse(await c.req.json());
    return c.json(await deps.previews.running.stop({ ownerId: c.get("ownerId"), sessionId: c.req.param("sessionId") }, c.req.param("serviceId")), 202);
  });
  app.get(`${base}/sessions/:sessionId/services/:serviceId/logs`, async c => {
    if (!deps.previews?.running) throw new GeneralAgentError("PREVIEW_UNAVAILABLE", "网页服务预览尚未配置", 503);
    const stream = z.enum(["stdout", "stderr"]).parse(c.req.query("stream"));
    const bytes = await deps.previews.running.logs({ ownerId: c.get("ownerId"), sessionId: c.req.param("sessionId") }, c.req.param("serviceId"), stream);
    return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename=${stream}.log`, "Cache-Control": "private, no-store" } });
  });
  app.post(`${base}/runs/:runId/answer`, async c => {
    const body = z.object({ questionId: Id, revision: z.number().int().positive(), input: z.unknown(), selectedOption: z.number().int().nonnegative().optional() }).strict().parse(await c.req.json());
    const result = await deps.store.answerQuestion(c.get("ownerId"), c.req.param("runId"), body.questionId, body.revision, body.input, body.selectedOption);
    deps.notify();
    return c.json(result, 202);
  });
  return app;
}
