import { z } from "zod";

// Browser-safe: keep this module free of filesystem, database and model runtime imports.
export const GENERAL_ATTACHMENT_LIMIT = 8;
export const GENERAL_ATTACHMENT_MAX_BYTES = 80 * 1024 * 1024;
export const IdSchema = z.string().trim().min(1).max(256);
export const RevisionSchema = z.number().int().positive();
export const ModelRefSchema = z.object({ service: IdSchema, model: IdSchema }).strict();
export type ModelRef = z.infer<typeof ModelRefSchema>;

export { ComposerCapabilityRefSchema, type ComposerCapabilityRef } from "./composer-contracts.js";

/** A business resource identifies the existing workflow; it never creates a second one. */
export const AgentInteractionBindingSchema = z.object({ kind: z.enum(["book", "source"]), id: IdSchema }).strict();
export type AgentInteractionBinding = z.infer<typeof AgentInteractionBindingSchema>;
export const AgentInteractionActionKindSchema = z.enum(["pause", "resume", "retry", "confirm", "reject", "cancel"]);
export const AgentInteractionTargetSchema = z.object({
  workflowId: IdSchema, version: z.number().int().nonnegative(), stepId: IdSchema.nullable(),
}).strict();
export const AgentInteractionCommandSchema = z.object({
  requestId: IdSchema, binding: AgentInteractionBindingSchema, kind: AgentInteractionActionKindSchema,
  target: AgentInteractionTargetSchema, feedback: z.string().optional(), model: ModelRefSchema.optional(),
  thinking: z.boolean().optional(),
}).strict();
export type AgentInteractionCommand = z.infer<typeof AgentInteractionCommandSchema>;
export const AgentInteractionSnapshotSchema = z.object({
  binding: AgentInteractionBindingSchema,
  status: z.enum(["idle", "queued", "running", "stopping", "paused", "awaiting_review", "failed", "succeeded", "cancelled"]),
  running: z.boolean(), message: z.string(), target: AgentInteractionTargetSchema.nullable(),
  actions: z.array(z.object({ kind: AgentInteractionActionKindSchema, label: z.string(), modelSelection: z.literal("current").optional() }).strict()),
}).strict();
export type AgentInteractionSnapshot = z.infer<typeof AgentInteractionSnapshotSchema>;

/** Shared projection only: no mutation, review, recovery or model calls occur here. */
export function workflowInteraction(binding: AgentInteractionBinding, workflow: {
  workflowId: string; version: number; status: string; currentStepId: string | null;
} | null, stepLabel: string, options: { stopping?: boolean; message?: string; cancellable?:boolean } = {}): AgentInteractionSnapshot {
  const labels = { idle: "尚未开始", queued: "等待调度", running: "执行中", stopping: "正在停止", paused: "已暂停",
    awaiting_review: "待你审阅", failed: "生成失败", succeeded: "本轮生成结束", cancelled: "已取消" };
  const status = options.stopping ? "stopping" : workflow?.status ?? "idle";
  const state = AgentInteractionSnapshotSchema.shape.status.parse(status);
  const kinds: Array<z.infer<typeof AgentInteractionActionKindSchema>> = state === "running" || state === "queued" ? ["pause"]
    : state === "paused" ? ["resume"] : state === "failed" ? ["retry"]
      : state === "awaiting_review" ? ["confirm", "reject"] : [];
  if(options.cancellable && workflow && !["succeeded","cancelled"].includes(state)) kinds.push("cancel");
  const actionLabels = { pause: "暂停", resume: "继续生成", retry: "重试", confirm: "通过，继续", reject: "退回修改",cancel:"取消后续生成" };
  return { binding, status: state, running: state === "queued" || state === "running" || state === "stopping",
    message: options.message || `${labels[state]}${stepLabel ? ` · ${stepLabel}` : ""}`,
    target: workflow ? { workflowId: workflow.workflowId, version: workflow.version, stepId: workflow.currentStepId } : null,
    actions: kinds.map(kind => ({ kind, label: actionLabels[kind] })) };
}

export const ResourceRefSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("attachment"), id: IdSchema, revision: RevisionSchema }).strict(),
  z.object({ kind: z.literal("artifact"), id: IdSchema, revision: RevisionSchema }).strict(),
]);
export type ResourceRef = z.infer<typeof ResourceRefSchema>;
export const MessagePartSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string().max(1_048_576) }).strict(),
  z.object({ type: z.literal("resource"), ref: ResourceRefSchema }).strict(),
]);
export type MessagePart = z.infer<typeof MessagePartSchema>;
const PromptReferencesSchema = z.array(z.object({
  kind: z.enum(["prompt-template", "prompt-template-once"]), id: IdSchema,
}).strict()).max(64);

export const ArtifactScopeSchema = z.object({
  kind: z.literal("novel_chapter"),
  bookId: IdSchema,
  chapterNumber: z.number().int().positive(),
  paragraphRange: z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() }).strict().optional(),
  selectedText: z.string().max(16_384).optional(),
}).strict();
export type ArtifactScope = z.infer<typeof ArtifactScopeSchema>;

export const AgentMessageInputSchema = z.object({
  messageId: IdSchema,
  sessionId: IdSchema,
  parts: z.array(MessagePartSchema).min(1).max(32),
  model: ModelRefSchema,
  imageModel: ModelRefSchema.optional(),
  selectedSkillAssetIds: z.array(IdSchema).max(64),
  selectedSkillVersions: z.record(z.string().regex(/^[1-9][0-9]{0,18}$/), RevisionSchema).optional(),
  selectedAgentAssetIds: z.array(IdSchema).max(64),
  capabilityRefs: z.array(z.object({ kind: IdSchema, id: IdSchema }).strict()).max(64),
  creationStrategy: z.enum(["fast", "simulate", "coding"]),
  creationMode: z.enum(["guided", "conversation", "film"]).optional(),
  officialPersonaId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  binding: AgentInteractionBindingSchema.optional(),
  artifactScope: ArtifactScopeSchema.optional(),
  /** An assignment uses the original Agent identity; its work context is separate from that identity. */
  workTeam: z.object({ teamId: IdSchema, taskId: IdSchema, agentUid: IdSchema }).strict().optional(),
  soulBot: z.object({ subjectId: IdSchema, name: z.string(), sequenceId: IdSchema,
    sequenceVersion: RevisionSchema, stageLabel: z.string() }).strict().optional(),
  thinking: z.boolean().optional(),
  // Existing book method slugs are not asset IDs; keep their original enable/disable semantics.
  requestedSkills: z.array(z.string()).optional(),
  disabledSkills: z.array(z.string()).optional(),
  theater: z.object({
    bookId:IdSchema,sessionUid:IdSchema,action:z.enum(["reply","discuss","autoplay","director_event"]),
    memberNames:z.array(z.string()).optional(),groupName:z.string().optional(),
    userMode:z.enum(["observe","participate","guide"]).optional(),mentions:z.array(z.string()).optional(),
    max:z.number().optional(),turns:z.number().optional(),
  }).strict().optional(),
  // Durable business selections for the existing book/book-create strategy.
  // Existing domain handlers still normalize commands and enforce their original review targets.
  bookContext:z.object({
    sessionKind:z.enum(["book","book-create"]),playMode:z.string().optional(),actionSource:z.string().optional(),
    requestedIntent:z.string().optional(),actionPayload:z.record(z.unknown()).optional(),promptRefs:PromptReferencesSchema.optional(),
    userAgent:z.boolean().optional(),brainstormCardId:z.string().optional(),approvalPolicy:z.enum(["review","auto"]).optional(),
    creationMode:z.enum(["guided","conversation","film"]).optional(),
  }).strict().optional(),
}).strict().superRefine((message, ctx) => {
  for (const assetId of Object.keys(message.selectedSkillVersions ?? {})) {
    if (!message.selectedSkillAssetIds.includes(assetId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["selectedSkillVersions", assetId], message: "A version must belong to an explicitly selected Skill" });
  }
  if (message.theater?.action!=="autoplay" && !message.parts.some(part => part.type === "resource" || part.text.trim().length > 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["parts"], message: "Message needs text or a resource" });
  }
  if (message.parts.filter(part => part.type === "resource").length > GENERAL_ATTACHMENT_LIMIT) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["parts"], message: `At most ${GENERAL_ATTACHMENT_LIMIT} resources per message` });
  }
});
export type AgentMessageInput = z.infer<typeof AgentMessageInputSchema>;

/** Explicit choices win; automatic routing changes the persona, never the selected model or tools. */
export function inferGeneralPersona(input?: Pick<AgentMessageInput, "parts" | "capabilityRefs" | "officialPersonaId">): string {
  if (input?.officialPersonaId) return input.officialPersonaId;
  const text = input?.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") ?? "";
  if (/拆书|拆解.{0,8}(小说|书籍|这本书)|分析.{0,8}(开篇|伏笔)/u.test(text)) return "tianwang";
  if (/图片|图像|封面|截图|画一|绘画|生图|润色|文风|打磨文字/u.test(text)) return "tiangong";
  if (/推演|仿真|模拟.{0,8}(人物|角色|选择)/u.test(text)) return "tianyan";
  if (input?.capabilityRefs.some(ref => ref.kind === "source")) return "tianwang";
  if (/脑洞|灵感|故事|小说|写书|写作/u.test(text)) return "tianmo";
  return "zhushen";
}

export const NovelCreationIntentSchema = z.object({
  title: z.string().trim().min(1).max(120), genre: z.string().trim().min(1).max(120),
  instruction: z.string().trim().min(1).max(20000), platform: z.enum(["qidian", "tomato", "feilu", "other"]),
  language: z.enum(["zh", "en"]), targetChapters: z.number().int().min(1).max(2000),
  chapterWordCount: z.number().int().min(1000).max(10000), templateIds: z.array(IdSchema).max(16),
  referenceBookIds: z.array(IdSchema).optional(),
  strategy: z.enum(["fast", "simulate"]), model: ModelRefSchema,
  promptRefs: PromptReferencesSchema.optional(),
  creationMode: z.enum(["guided", "conversation"]).optional(),
}).strict();
export type NovelCreationIntent = z.infer<typeof NovelCreationIntentSchema>;
export const NovelQuestionActionSchema = z.object({
  kind: z.literal("novel_creation"), proposalId: IdSchema, digest: z.string().regex(/^[a-f0-9]{64}$/), intent: NovelCreationIntentSchema,
}).strict();
export type NovelQuestionAction = z.infer<typeof NovelQuestionActionSchema>;

/**
 * 短篇创作意图：意图卡确认后由后台执行器**一次性跑完**（大纲→推演→正文→包装），
 * 没有分步工作台。章数/每章字数区间与 core 短篇管线的执行层校验共用同一组常量
 * （agents/short-fiction.ts），确认卡和执行层不再各说各话。
 */
export const SHORT_CREATION_ROUNDS = 24;
export const ShortCreationIntentSchema = z.object({
  direction: z.string().trim().min(1).max(20000),
  chapters: z.number().int().min(12).max(18),
  charsPerChapter: z.number().int().min(900).max(1200),
  language: z.enum(["zh", "en"]),
  cover: z.boolean(),
  /** 是否附世界模拟推演（会员仿真权益；只跑一次，SHORT_CREATION_ROUNDS 轮）。 */
  simulate: z.boolean(),
  model: ModelRefSchema,
}).strict();
export type ShortCreationIntent = z.infer<typeof ShortCreationIntentSchema>;
export const ShortQuestionActionSchema = z.object({
  kind: z.literal("short_creation"), proposalId: IdSchema, digest: z.string().regex(/^[a-f0-9]{64}$/), intent: ShortCreationIntentSchema,
}).strict();
export type ShortQuestionAction = z.infer<typeof ShortQuestionActionSchema>;

/**
 * 聊天里的确认动作卡：长篇六师（novel_creation）与短篇一次性生成（short_creation）
 * 共用同一个「提问-确认-启动」协议，kind 判别。
 */
export const GeneralQuestionActionSchema = z.discriminatedUnion("kind", [
  NovelQuestionActionSchema,
  ShortQuestionActionSchema,
]);
export type GeneralQuestionAction = z.infer<typeof GeneralQuestionActionSchema>;

export const RunStatusSchema = z.enum([
  "queued", "waiting_resources", "running", "waiting_user", "waiting_external",
  "cancelling", "succeeded", "failed", "cancelled", "interrupted",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;
export const ToolStatusSchema = z.enum(["prepared", "executing", "succeeded", "failed", "cancelled", "unknown"]);
export type ToolStatus = z.infer<typeof ToolStatusSchema>;
export const GeneralToolReceiptSchema=z.object({callId:IdSchema,name:IdSchema,status:ToolStatusSchema,receipt:z.unknown(),args:z.unknown().optional()}).strict();
export type GeneralToolReceipt=z.infer<typeof GeneralToolReceiptSchema>;
export const AttachmentStatusSchema = z.enum(["uploading", "stored", "parsing", "ready", "failed"]);
export type AttachmentStatus = z.infer<typeof AttachmentStatusSchema>;
export const GeneralAttachmentSchema = z.object({
  id: IdSchema, revision: RevisionSchema, filename: z.string(), mimeType: z.string(), byteLength: z.number().int().nonnegative(), status: AttachmentStatusSchema,
  kind: z.enum(["text", "image"]).optional(), charCount: z.number().int().nonnegative().optional(), encoding: z.string().optional(),
  ocrPages: z.array(z.number().int().positive()).optional(), ocrCompletedPages: z.array(z.number().int().positive()).optional(), ocrUncertainPages: z.array(z.number().int().positive()).optional(),
  error: z.object({ code: z.string(), message: z.string() }).strict().optional(),
}).strict();
export type GeneralAttachment = z.infer<typeof GeneralAttachmentSchema>;
export const GeneralSkillSummarySchema = z.object({
  assetId: IdSchema, id: IdSchema, title: z.string(), description: z.string(), version: RevisionSchema, creatorName: z.string(), catalogGroup: z.enum(["strategist", "source-team", "creation", "writing-craft", "quality", "genre", "external", "builtin", "other"]).optional(),
  subtype: z.string().optional(),
}).strict();
export type GeneralSkillSummary = z.infer<typeof GeneralSkillSummarySchema>;
export const SourceSpanSchema = z.object({
  attachmentId: IdSchema,
  revision: RevisionSchema,
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  page: z.number().int().positive().optional(),
  chapterId: IdSchema.optional(),
}).strict().refine(span => span.end >= span.start, { path: ["end"], message: "End precedes start" });
export type SourceSpan = z.infer<typeof SourceSpanSchema>;
export const ArtifactKindSchema = z.enum(["report", "image", "code", "file", "skill"]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;
export const ArtifactRefSchema = z.object({
  id: IdSchema, revision: RevisionSchema, kind: ArtifactKindSchema, title: z.string().min(1).max(512),
}).strict();
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;
export const GeneralToolResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("succeeded"), summary: z.string(), artifacts: z.array(ArtifactRefSchema), citations: z.array(SourceSpanSchema) }).strict(),
  z.object({ status: z.literal("running"), summary: z.string(), runId: IdSchema, workflowId: IdSchema.optional() }).strict(),
  z.object({ status: z.literal("waiting_user"), questionId: IdSchema, question: z.string().min(1), options: z.array(z.string()) }).strict(),
  z.object({ status: z.literal("failed"), code: IdSchema, message: z.string(), retryable: z.boolean() }).strict(),
  z.object({ status: z.literal("cancelled"), summary: z.string() }).strict(),
]);
export type GeneralToolResult = z.infer<typeof GeneralToolResultSchema>;

const EventBase = z.object({
  eventId: IdSchema, sessionId: IdSchema, runId: IdSchema,
  seq: z.number().int().positive(), createdAt: z.string().datetime({ offset: true }),
});
export const AgentDestinationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("creation"), messageId: IdSchema, instruction: z.string().min(1).max(20000),
    bookId: IdSchema.optional(),
    mode: z.enum(["guided", "conversation", "film"]), promptRefs: PromptReferencesSchema.optional(),
    novelSources: z.array(z.object({ skillId: IdSchema, graphId: IdSchema, title: z.string().min(1) }).strict()).max(16).optional(),
    templateResourceIds: z.array(IdSchema).max(16).optional() }).strict(),
  z.object({ kind: z.literal("deconstruction"), sourceId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/) }).strict(),
]);
export type AgentDestination = z.infer<typeof AgentDestinationSchema>;

/** Only receipts from the matching workflow tool can open a professional page. */
export function destinationFromTool(name: string, receipt: unknown): AgentDestination | undefined {
  const details = (receipt as { details?: Record<string, unknown> } | null)?.details;
  const value = name === "open_novel_creation" || name === "start_novel_creation" ? details?.destination
    : name === "tianwang_deconstruct_source" && details?.status === "waiting_external"
      ? { kind: "deconstruction", sourceId: details.sourceId } : undefined;
  const result = AgentDestinationSchema.safeParse(value);
  return result.success ? result.data : undefined;
}
export const PublicEventSchema = z.discriminatedUnion("type", [
  EventBase.extend({ type: z.literal("message"), payload: z.object({
    messageId: IdSchema, role: z.enum(["user", "assistant"]), parts: z.array(MessagePartSchema),
    final: z.boolean().optional(),
    sender: z.object({id:z.string().optional(),name:z.string().optional(),avatarUrl:z.string().optional()}).strict().optional(),
    presentation:z.object({kind:z.enum(["user","agent","system"]).optional(),action:z.string().optional(),round:z.number().optional(),timestamp:z.number().optional()}).strict().optional(),
  }).strict() }).strict(),
  EventBase.extend({ type: z.literal("status"), payload: z.object({
    status: RunStatusSchema, summary: z.string(),
    progress: z.object({ current: z.number().nonnegative(), total: z.number().positive(), label: z.string() }).strict()
      .refine(progress => progress.current <= progress.total).optional(),
  }).strict() }).strict(),
  EventBase.extend({ type: z.literal("tool"), payload: z.object({
    callId: IdSchema, name: IdSchema, label: z.string(), status: ToolStatusSchema,
    summary: z.string().optional(), artifacts: z.array(ArtifactRefSchema).optional(),
    destination: AgentDestinationSchema.optional(),
  }).strict() }).strict(),
  EventBase.extend({ type: z.literal("artifact"), payload: z.object({ artifact: ArtifactRefSchema }).strict() }).strict(),
  EventBase.extend({ type: z.literal("question"), payload: z.object({
    questionId: IdSchema, question: z.string().min(1), options: z.array(z.string()), revision: RevisionSchema,
    state: z.enum(["pending", "answered", "closed"]).optional(),
    action: GeneralQuestionActionSchema.optional(),
  }).strict() }).strict(),
  EventBase.extend({ type: z.literal("input_applied"), payload: z.object({
    messageId: IdSchema, appliedTo: z.enum(["current_turn", "next_task"]),
  }).strict() }).strict(),
]);
export type PublicEvent = z.infer<typeof PublicEventSchema>;
export type PublicEventData = PublicEvent extends infer E
  ? E extends PublicEvent ? Pick<E, "type" | "payload"> : never : never;

export const GeneralSessionSnapshotSchema = z.object({
  projected: z.boolean().optional(), historyCursor: z.number().int().positive().nullable().optional(),
  bindings: z.array(AgentInteractionBindingSchema).optional(),
  sessionId: IdSchema, sessionKind: z.literal("general"), cursor: z.number().int().nonnegative(),
  messages: z.array(z.object({ state: z.enum(["pending", "applied", "cancelled"]) }).passthrough().transform((value, ctx) => {
    const { state, ...input } = value;
    const parsed = AgentMessageInputSchema.safeParse(input);
    if (!parsed.success) { for (const issue of parsed.error.issues) ctx.addIssue(issue); return z.NEVER; }
    return { ...parsed.data, state };
  })),
  runs: z.array(z.object({ id: IdSchema, status: RunStatusSchema, summary: z.string(), revision: RevisionSchema, cancelRequested: z.boolean() }).strict()),
  events: z.array(PublicEventSchema), artifacts: z.array(ArtifactRefSchema), attachments: z.array(GeneralAttachmentSchema),
}).strict();
export type GeneralSessionSnapshot = z.infer<typeof GeneralSessionSnapshotSchema>;

export const LegacyAttachmentSchema = z.object({
  id: IdSchema, filename: z.string().min(1).max(512), mediaType: z.string().max(256), dataUrl: z.string().min(1),
}).strict();
export type LegacyAttachment = z.infer<typeof LegacyAttachmentSchema>;

export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
