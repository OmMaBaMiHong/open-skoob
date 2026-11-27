import { createHash } from "node:crypto";
import { Type } from "@earendil-works/pi-ai";
import { NovelCreationIntentSchema, ShortCreationIntentSchema, SHORT_CREATION_ROUNDS,
  SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER, SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER,
  generalTextResult, normalizeCreationStrategy, pinSelectedNovelSources, requestThinkingOverride, type AgentMessageInput, type GeneralCapability, type NovelCreationIntent,
  type ShortCreationIntent, type CreationLoopService, type WorkflowSnapshot } from "@skoob/core";
import { GeneralAgentError, getShortStory, type GeneralAgentStore, type GeneralRunLease, type GeneralRun,
  type GeneralExternalTask, type GeneralExternalObservation } from "@skoob/core/db";

import { selectedPromptReferences } from "./prompt-references.js";
import { withSelectedTemplateResources } from "../template-resource-context.js";
import { readNovelSourceSelections, findPublishedNovelSources } from "../novel-source-service.js";

export interface GeneralCreationRequest {
  thinking?: boolean;
  ownerId: string; sessionId: string; runId: string; bookId: string; workflowId: string; proposalId: string; digest: string; intent: NovelCreationIntent;
}
export interface GeneralCreationPorts {
  authorize: (ownerId: string, intent: NovelCreationIntent, bookId?: string) => Promise<void>;
  start: (request: GeneralCreationRequest) => Promise<void>;
  status: (ownerId: string, bookId: string, workflowId: string) => Promise<WorkflowSnapshot | null>;
  stop: (ownerId: string, bookId: string, workflowId: string) => Promise<WorkflowSnapshot | { status: "not_started" } | null>;
}
function digest(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
export function creationIdentity(ownerId: string, sessionId: string, proposalId: string) {
  return digest({ ownerId, sessionId, proposalId }).slice(0, 40);
}

/** Apply an already recorded chat approval to the same Plan's intent, including a fresh Plan with no active step. */
export async function continueConfirmedNovelIntent(service: Pick<CreationLoopService, "status" | "runNext" | "review">,
  workflowId: string, assertActive: () => Promise<void>): Promise<WorkflowSnapshot> {
  let snapshot = await service.status(workflowId);
  await assertActive();
  if (snapshot.status === "queued" && snapshot.steps.some(step => step.id === "intent" && step.status === "pending")) {
    snapshot = await service.runNext(workflowId);
  }
  await assertActive();
  if (snapshot.status === "awaiting_review" && snapshot.currentStepId === "intent") {
    snapshot = await service.review(workflowId, "intent", { decision: "confirm" });
  }
  return snapshot;
}

/** Conversation adapter only. All six-master generation stays in CreationLoopService. */
export class GeneralCreationTools {
  constructor(readonly store: GeneralAgentStore, readonly ports: GeneralCreationPorts) {}
  capabilities(lease: GeneralRunLease, input: AgentMessageInput): GeneralCapability[] {
    return [{ available: true, effect: "private_write", replaySafe: true, tool: {
      name: "propose_novel_creation", label: "生成创作意图卡",
      description: "兼容历史聊天意图卡与没有导航能力的入口。新长篇创作请求应优先 open_novel_creation，直接进入工作台探索和确认意图。用户正在修改既有聊天意图卡时，用此工具更新可修改的意图卡；补充要求或选定方向后汇总当前会话要求更新卡片，不需要再征求是否正式开书。书名未定可拟暂名，未定设定写入 instruction 标明待定，平台和篇幅可使用默认值。世界观、大纲与正文由确认后的六师 Plan 生成。仅讨论写法、普通聊天、代码、改写、材料分析不使用此工具。此工具不创建书籍，用户确认卡片后才能调用 start_novel_creation。执行策略和模型跟随用户选择。",
      parameters: Type.Object({ title: Type.String({ minLength: 1, maxLength: 120 }), genre: Type.String({ minLength: 1, maxLength: 120 }),
        instruction: Type.String({ minLength: 1, maxLength: 20000 }), platform: Type.Optional(Type.Union([Type.Literal("qidian"), Type.Literal("tomato"), Type.Literal("feilu"), Type.Literal("other")])),
        language: Type.Optional(Type.Union([Type.Literal("zh"), Type.Literal("en")])), targetChapters: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })),
        chapterWordCount: Type.Optional(Type.Integer({ minimum: 1000, maximum: 10000 })), templateIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 16 })),
      }, { additionalProperties: false }),
      execute: async (stepKey, args) => {
        const selectedSources = await readNovelSourceSelections(input.selectedSkillAssetIds);
        const teams = await Promise.all(input.capabilityRefs.filter(ref => ref.kind === "book-team"
          && !selectedSources.some(source => source.graphId === ref.id || source.sourceBookAssetId === ref.id))
          .filter(ref => !ref.id.startsWith("cloud:"))
          .map(ref => findPublishedNovelSources(lease.ownerId, { bookId: ref.id })));
        const cloudSources = input.capabilityRefs.filter(ref => ref.kind === "cloud-template" || (ref.kind === "book-team" && ref.id.startsWith("cloud:"))).map(ref => ref.id);
        const intent = NovelCreationIntentSchema.parse({ platform: "qidian", language: "zh", targetChapters: 500, chapterWordCount: 2000,
          ...(args as Record<string, unknown>), creationMode: input.creationMode === "conversation" ? "conversation" : "guided", strategy: normalizeCreationStrategy(input.creationStrategy), model: input.model,
          templateIds: withSelectedTemplateResources(pinSelectedNovelSources(
            [...((args as { templateIds?: string[] }).templateIds ?? []), ...cloudSources], [...selectedSources, ...teams.flat()]),
            input.capabilityRefs.filter(ref => ref.kind === "template-resource").map(ref => ref.id)),
          referenceBookIds: input.capabilityRefs.filter(ref => ref.kind === "book-team").map(ref => ref.id),
          promptRefs: selectedPromptReferences(input.capabilityRefs).length ? selectedPromptReferences(input.capabilityRefs) : undefined });
        const proposalId = `novel-${digest({ runId: lease.id, stepKey }).slice(0, 40)}`;
        const action = { kind: "novel_creation" as const, proposalId, digest: digest(intent), intent };
        const question = `确认创作《${intent.title}》：${intent.genre}，预计 ${intent.targetChapters} 章，每章约 ${intent.chapterWordCount} 字。${intent.strategy === "fast" ? "六师创作，跳过天衍仿真" : "六师创作并启用天衍仿真"}。模型：${intent.model.service} / ${intent.model.model}。确认后开始生成世界观，后续步骤在工作台审阅。`;
        const options = ["确认意图并开始创作", "先修改意图"];
        const saved = await this.store.recordQuestion(lease, { callId: stepKey, question, options, action });
        return generalTextResult({ status: "waiting_user", ...saved, question, options, action });
      },
    } }, { available: true, effect: "private_write", preflight: async args => {
      const action = await this.store.readApprovedAction(lease, (args as { proposalId: string }).proposalId);
      if (action.kind !== "novel_creation") throw new GeneralAgentError("ACTION_CHANGED", "确认记录不是长篇创作意图，请重新生成确认卡");
      await this.ports.authorize(lease.ownerId, action.intent, `general-novel-${creationIdentity(lease.ownerId, lease.sessionId, action.proposalId)}`);
    }, tool: {
      name: "start_novel_creation", label: "启动六师创作",
      description: "使用用户已确认的 proposalId 启动既有六师创作。书名、模型和策略从确认记录读取，不能从工具参数改写。返回工作流状态和工作台链接，不代表整本书已写完。",
      parameters: Type.Object({ proposalId: Type.String({ minLength: 1, maxLength: 256 }) }, { additionalProperties: false }),
      execute: async (stepKey, args, signal) => {
        signal?.throwIfAborted();
        const action = await this.store.readApprovedAction(lease, (args as { proposalId: string }).proposalId);
        if (action.kind !== "novel_creation") throw new GeneralAgentError("ACTION_CHANGED", "确认记录不是长篇创作意图，请重新生成确认卡");
        const identity = creationIdentity(lease.ownerId, lease.sessionId, action.proposalId);
        await this.ports.authorize(lease.ownerId, action.intent, `general-novel-${identity}`);
        const request: GeneralCreationRequest = { ownerId: lease.ownerId, sessionId: lease.sessionId, runId: lease.id, bookId: `general-novel-${identity}`,
          workflowId: `general-creation-${identity}`, proposalId: action.proposalId, digest: action.digest, intent: action.intent,
          thinking: requestThinkingOverride() ?? input.thinking };
        await this.store.recordExternalTask(lease, { stepKey, kind: "novel_creation", externalId: request.workflowId,
          resourceId: request.bookId, metadata: { request } });
        signal?.throwIfAborted(); await this.store.readRun(lease);
        await this.ports.start(request);
        return generalTextResult({ status: "waiting_external", bookId: request.bookId, workflowId: request.workflowId,
          workbenchUrl: `/${action.intent.creationMode === "conversation" ? "conversation" : "workbench"}/${request.bookId}`, summary: "六师创作已启动，正在准备世界观",
          destination: { kind: "creation", bookId: request.bookId, messageId: input.messageId, instruction: action.intent.instruction, mode: action.intent.creationMode ?? "guided" } });
      },
    } }];
  }

  async observe(run: GeneralRun, task: GeneralExternalTask): Promise<GeneralExternalObservation | null> {
    if (task.kind !== "novel_creation") return null;
    const observed = run.cancelRequested
      ? await this.ports.stop(run.ownerId, task.resourceId, task.externalId)
      : await this.ports.status(run.ownerId, task.resourceId, task.externalId);
    if (observed?.status === "not_started") return { state: "cancelled", summary: "创作已停止，工作流尚未启动",
      receipt: generalTextResult({ status: "cancelled", workflowId: task.externalId, started: false }) };
    if (run.cancelRequested && !observed) return { state: "running", summary: "正在停止创作初始化，等待执行器退出" };
    let snapshot = observed;
    if (!run.cancelRequested && (!snapshot || snapshot.status === "queued" || (snapshot.status === "awaiting_review" && snapshot.currentStepId === "intent"))) {
      const request = task.metadata.request as GeneralCreationRequest;
      const approved = (run.checkpoint.approvedActions as Record<string, { action?: { digest?: string } }> | undefined)?.[request?.proposalId];
      if (!approved?.action || approved.action.digest !== request.digest || request.ownerId !== run.ownerId || request.runId !== run.id || request.bookId !== task.resourceId || request.workflowId !== task.externalId) throw new GeneralAgentError("ACTION_NOT_CONFIRMED", "恢复创作时缺少一致的确认记录");
      await this.ports.authorize(run.ownerId, request.intent, request.bookId);
      // Resume only the same deterministic book/workflow, never dispatch a replacement.
      await this.ports.start(request);
      snapshot = await this.ports.status(run.ownerId, task.resourceId, task.externalId);
    }
    if (!snapshot) return null;
    const links = { bookId: task.resourceId, workflowId: task.externalId, workbenchUrl: `/workbench/${task.resourceId}` };
    if (snapshot.status === "cancelled") return { state: "cancelled", summary: "本次创作已停止，已有内容保留",
      receipt: generalTextResult({ status: "cancelled", ...links }) };
    if (snapshot.status === "failed") return { state: "failed", summary: "创作在当前步骤失败，可在工作台查看并重试",
      receipt: generalTextResult({ status: "failed", stepId: snapshot.currentStepId, ...links }) };
    // Another initializer may still hold the dispatch lease. The already-approved
    // intent is not a delivered generation stage; keep observing the same task.
    if (!run.cancelRequested && snapshot.status === "awaiting_review" && snapshot.currentStepId === "intent") {
      return { state: "running", summary: "正在衔接已确认的意图与世界观生成" };
    }
    if (snapshot.status === "awaiting_review" || snapshot.status === "succeeded" || snapshot.status === "paused") return {
      state: "succeeded", summary: snapshot.status === "awaiting_review" ? "当前创作步骤已生成，等待审阅" : snapshot.status === "paused" ? "创作已暂停，进度保留" : "本轮创作流程已完成",
      receipt: generalTextResult({ status: snapshot.status, ...links, currentStepId: snapshot.currentStepId,
        steps: snapshot.steps.map(step => ({ id: step.id, status: step.status, output: step.output })) }),
    };
    return { state: "running", summary: `六师创作进行中：${snapshot.currentStepId ?? "准备创作"}` };
  }
}

// ---------------------------------------------------------------------------
// 短篇小说：意图卡确认后由后台执行器一次性跑完（没有分步工作台）。
// 协议与长篇同构（propose → 用户确认 → start → external task → observe），
// 但产物是 short_story 一行 + shorts/<story_id>/，完成后直接给阅读链接。
// ---------------------------------------------------------------------------

export interface GeneralShortCreationRequest {
  ownerId: string; sessionId: string; runId: string; storyId: string; proposalId: string; digest: string; intent: ShortCreationIntent;
}
export interface GeneralShortCreationPorts {
  /** 账号可用性 + 仿真权益复核（intent.simulate 为 true 时必须有权益）。 */
  authorize: (ownerId: string, intent: ShortCreationIntent) => Promise<void>;
  /** 后台执行（建 short_story 行 + 跑 core 短篇管线）。 */
  start: (request: GeneralShortCreationRequest) => Promise<void>;
  /** 用户点停止：中断后台管线（执行器把行标成 failed）。 */
  stop: (ownerId: string, storyId: string) => Promise<void>;
}

export class GeneralShortCreationTools {
  constructor(readonly store: GeneralAgentStore, readonly ports: GeneralShortCreationPorts,
    /** 仿真权益判定（propose 时决定意图卡是否附推演；start 时 authorize 再复核）。 */
    private readonly resolveSimulationAccess: (ownerId: string) => Promise<boolean>) {}

  capabilities(lease: GeneralRunLease, input: AgentMessageInput): GeneralCapability[] {
    return [{ available: true, effect: "private_write", replaySafe: true, tool: {
      name: "propose_short_creation", label: "生成短篇意图卡",
      description: "用户明确要写一篇短篇小说并接受一次性生成（12-18 章，每章约千字，完成即成品）时，整理短篇创作意图。普通聊天、长篇小说、改写、材料分析不使用此工具。此工具不生成正文，用户确认卡片后才会调用 start_short_creation。模型跟随用户选择。",
      parameters: Type.Object({
        direction: Type.String({ minLength: 1, maxLength: 5000, description: "Short fiction direction: genre, protagonist pressure, core conflict, desired payoff." }),
        chapters: Type.Optional(Type.Integer({ minimum: 12, maximum: 18, description: "Target chapter count, 12-18. Default 12." })),
        charsPerChapter: Type.Optional(Type.Integer({ minimum: 900, maximum: 1200, description: "Per-chapter Chinese characters (zh) or English words (en). Default 1000 / 650." })),
        language: Type.Optional(Type.Union([Type.Literal("zh"), Type.Literal("en")])),
        cover: Type.Optional(Type.Boolean({ description: "Whether to attempt AI cover generation after the text. Default true." })),
      }, { additionalProperties: false }),
      execute: async (stepKey, args) => {
        const language = (args as { language?: "zh" | "en" }).language ?? "zh";
        const simulate = input.creationStrategy === "simulate" && await this.resolveSimulationAccess(lease.ownerId).catch(() => false);
        const intent = ShortCreationIntentSchema.parse({
          direction: (args as { direction: string }).direction,
          chapters: (args as { chapters?: number }).chapters ?? 12,
          charsPerChapter: (args as { charsPerChapter?: number }).charsPerChapter
            ?? (language === "en" ? SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER : SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER),
          language, cover: (args as { cover?: boolean }).cover ?? true, simulate,
          model: input.model,
        });
        const proposalId = `short-${digest({ runId: lease.id, stepKey }).slice(0, 40)}`;
        const action = { kind: "short_creation" as const, proposalId, digest: digest(intent), intent };
        const question = `确认创作短篇小说：${intent.direction.slice(0, 120)}。完整 ${intent.chapters} 章、每章约 ${intent.charsPerChapter} ${intent.language === "en" ? "词" : "字"}，确认后一次生成大纲、正文与包装${intent.simulate ? `，写正文前先跑 ${SHORT_CREATION_ROUNDS} 轮世界模拟推演` : ""}${intent.cover ? "，并尝试生成封面" : ""}。模型：${intent.model.service} / ${intent.model.model}。`;
        const options = ["确认，开始生成短篇", "先修改"];
        const saved = await this.store.recordQuestion(lease, { callId: stepKey, question, options, action });
        return generalTextResult({ status: "waiting_user", ...saved, question, options, action });
      },
    } }, { available: true, effect: "private_write", preflight: async args => {
      const action = await this.store.readApprovedAction(lease, (args as { proposalId: string }).proposalId);
      if (action.kind !== "short_creation") throw new GeneralAgentError("ACTION_CHANGED", "确认记录不是短篇创作意图，请重新生成确认卡");
      await this.ports.authorize(lease.ownerId, action.intent);
    }, tool: {
      name: "start_short_creation", label: "启动短篇生成",
      description: "使用用户已确认的 proposalId 启动既有短篇生成。方向、章数、模型与推演开关从确认记录读取，不能从工具参数改写。返回后短篇在后台一次生成，完成回执带阅读链接。",
      parameters: Type.Object({ proposalId: Type.String({ minLength: 1, maxLength: 256 }) }, { additionalProperties: false }),
      execute: async (stepKey, args, signal) => {
        signal?.throwIfAborted();
        const action = await this.store.readApprovedAction(lease, (args as { proposalId: string }).proposalId);
        if (action.kind !== "short_creation") throw new GeneralAgentError("ACTION_CHANGED", "确认记录不是短篇创作意图，请重新生成确认卡");
        await this.ports.authorize(lease.ownerId, action.intent);
        // storyId 由确认身份确定性推导：同一次确认重跑=同一篇（管线按它断点续跑）。
        const storyId = `short-${creationIdentity(lease.ownerId, lease.sessionId, action.proposalId)}`;
        const request: GeneralShortCreationRequest = { ownerId: lease.ownerId, sessionId: lease.sessionId, runId: lease.id,
          storyId, proposalId: action.proposalId, digest: action.digest, intent: action.intent };
        await this.store.recordExternalTask(lease, { stepKey, kind: "short_creation", externalId: storyId,
          resourceId: storyId, metadata: { request } });
        signal?.throwIfAborted(); await this.store.readRun(lease);
        await this.ports.start(request);
        return generalTextResult({ status: "waiting_external", storyId,
          summary: "短篇正在后台生成（大纲 → 推演 → 正文 → 包装），完成后可在作品库阅读" });
      },
    } }];
  }

  async observe(run: GeneralRun, task: GeneralExternalTask): Promise<GeneralExternalObservation | null> {
    if (task.kind !== "short_creation") return null;
    if (run.cancelRequested) {
      await this.ports.stop(run.ownerId, task.externalId).catch(() => undefined);
      return { state: "running", summary: "正在停止短篇生成，等待执行器退出" };
    }
    const row = await getShortStory({ storyId: task.externalId }).catch(() => null);
    if (!row) return null;
    if (row.status === "generating") {
      return { state: "running", summary: `短篇生成中：${row.stage || "准备中"}` };
    }
    if (row.status === "failed") {
      return { state: "failed", summary: `短篇生成失败：${row.error || "未知原因"}`,
        receipt: generalTextResult({ status: "failed", storyId: row.storyId, error: row.error || "unknown" }) };
    }
    return { state: "succeeded", summary: `短篇《${row.title || row.direction.slice(0, 40)}》已完成（${row.chapterCount} 章）`,
      receipt: generalTextResult({ status: "succeeded", shortId: String(row.id), storyId: row.storyId,
        title: row.title, chapters: row.chapterCount, readerUrl: `/short/${row.id}` }) };
  }
}
