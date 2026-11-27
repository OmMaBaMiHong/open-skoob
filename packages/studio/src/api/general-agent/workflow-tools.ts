import { createHash } from "node:crypto";
import { Type } from "@earendil-works/pi-ai";
import { generalTextResult, runGeneralDeconstruction, ResourceRefSchema, requestThinkingOverride, type AgentMessageInput, type GeneralAttachmentService, type GeneralCapability,
  type GeneralSourceDocument, type DeconstructInput, type DeconstructionExecution } from "@skoob/core";
import { GeneralAgentError, readAnalysisFile, readSourceRow, readSourceOriginal, readDeconstructionState, isDeconstructionExecuting,
  readDeconstructionExecution, readDeconstructionRecordLifecycle, assertDeconstructionRecordActive, claimDeconstructionExecution, withDeconstructionRequestLock, withSourceStoreSignal,
  type GeneralAgentStore, type GeneralRunLease, type GeneralRun, type GeneralExternalTask, type GeneralExternalObservation,
  type TianwangSourceRow, listSources, listSourcesByOriginal } from "@skoob/core/db";
import type { StudioTianwangRuntime } from "../tianwang-runtime.js";
import { selectedPromptReferences } from "./prompt-references.js";
import { withExecutionModel } from "../execution-model.js";
import { tianwangSourceWriter } from "../tianwang-source-io.js";
import { findPublicDeconstructionTemplates } from "../deconstruction-template-match.js";
import { findPublishedNovelSources } from "../novel-source-service.js";

function sourceRevision(source: TianwangSourceRow) {
  return Number.parseInt(createHash("sha256").update(source.originalSha256 + source.canonicalSha256).digest("hex").slice(0, 12), 16) + 1;
}
export async function ownedSource(ownerId: string, id: string, newAttempt = false) {
  const source = await readSourceRow(id);
  if (!source || (source.ownerUserId !== null && source.ownerUserId !== ownerId)) throw new GeneralAgentError("NOT_FOUND", "母本不存在或不可访问", 404);
  const lifecycle = newAttempt ? await readDeconstructionRecordLifecycle(id) : null;
  if (!newAttempt || lifecycle?.purgeState) await assertDeconstructionRecordActive(id);
  return source;
}

const PRESERVED_RESULTS_MESSAGE = "暂停或中断不删除已有成果。analyzedChapters 是已处理范围，成功章纲以实际成果为准；不能将尚无完整报告说成尚无分析结果，可在成果入口查看已保存的原文、章纲和档案。";

async function bindExecutionStarted(store: GeneralAgentStore, lease: GeneralRunLease, stepKey: string, execution: DeconstructionExecution) {
  try {
    return await store.bindExternalTaskExecution(lease, stepKey, execution.id);
  } catch (error) {
    if (error instanceof GeneralAgentError && ["LEASE_LOST", "RUN_CANCELLED"].includes(error.code)) throw error;
    console.warn(`[GeneralAgent] Could not link deconstruction execution run=${lease.id} step=${stepKey}`);
    return undefined;
  }
}

export class GeneralNovelWorkflowTools {
  constructor(readonly store: GeneralAgentStore, readonly attachments: GeneralAttachmentService, readonly runtime: StudioTianwangRuntime) {}

  async sourceContext(ownerId: string, id: string, currentPage = false) {
    const source = await ownedSource(ownerId, id);
    const state = await readDeconstructionState(id);
    return { kind: "source", id, currentPage, revision: sourceRevision(source), title: source.title, chapterCount: source.chapterCount,
      progress: state ? { stage: state.stage, paused: state.paused, analyzedChapters: state.scopeChapters, totalChapters: source.chapterCount,
        failedStage: state.failedStage, failedReason: state.failedReason } : null,
      resultUrl: `/deconstruction/${id}`,
      instruction: (currentPage ? "这是当前页面绑定的书籍，用户询问当前进度时以本记录为准。" : "这是参考书籍，不代表当前页面。")
        + "progress 是本轮从数据库读取的最新状态，优先于旧对话中的任务回执；ready 表示拆书已完成，scope/analyzedChapters 是已保存的分析章数。历史取消或失败不表示当前成果不存在。所有原文章节已保存；局部拆解只限制分析范围。用户要继续时用 tianwang_resume_deconstruction：再拆N章用 additionalChapters，拆完剩余用 remaining，重试用 retry。续跑不要重新导入当前书、创建新母本或改写原文。仅当用户明确要求重新拆解时，使用 tianwang_deconstruct_source 并设置 newAttempt=true，保留旧成果。" };
  }

  async conversation(ownerId: string, sourceId: string) {
    const source = await ownedSource(ownerId, sourceId);
    try {
      const { sessionId, task } = await this.store.readExternalConversation(ownerId, "deconstruction", sourceId);
      const original = ResourceRefSchema.safeParse((task.metadata.trace as { source?: unknown } | undefined)?.source);
      return { ...await this.store.openInteraction(ownerId,{kind:"source",id:sourceId},sessionId), model: task.metadata.model as AgentMessageInput["model"],
        ...(original.success && original.data.kind === "attachment" ? { original: { sessionId, ref: original.data,
          filename: source.originalFileName, encoding: source.sourceEncoding } } : {}) };
    }
    catch (error) { if (!(error instanceof GeneralAgentError) || error.code !== "EXECUTION_CONTEXT_MISSING") throw error; }
    return { ...await this.store.openInteraction(ownerId,{kind:"source",id:sourceId}), model: undefined };
  }

  async loadSource(lease: GeneralRunLease, ref: DeconstructInput["source"], newAttempt = false): Promise<GeneralSourceDocument> {
    if (ref.kind === "artifact") throw new GeneralAgentError("UNSUPPORTED_SOURCE", "请引用原始小说附件或母本，报告不作为小说原件");
    let attachmentRef = ref.kind === "attachment" ? ref : undefined;
    if (ref.kind === "source") {
      const source = await ownedSource(lease.ownerId, ref.id, newAttempt);
      if (sourceRevision(source) !== ref.revision) throw new GeneralAgentError("RESOURCE_REVISION_CHANGED", "母本已更新，请重新读取当前版本");
      const bytes = await readSourceOriginal(ref.id, source.originalFileName);
      if (createHash("sha256").update(bytes).digest("hex") !== source.originalSha256) throw new GeneralAgentError("STORAGE_INTEGRITY", "母本原件校验失败");
      // Snapshot the authorized revision into this conversation. Its spans remain
      // resolvable even if the legacy source catalog is subsequently changed.
      const uploaded = await this.attachments.upload(lease.ownerId, lease.sessionId, {
        clientUploadId: `source:${ref.id}:${ref.revision}`, filename: source.originalFileName,
        encoding: source.sourceEncoding, stream: (async function* () { yield bytes; })(),
      });
      if (uploaded.status !== "ready") await this.attachments.parse(lease.ownerId, lease.sessionId, uploaded.id, uploaded.revision, source.sourceEncoding);
      attachmentRef = { kind: "attachment", id: uploaded.id, revision: uploaded.revision };
    }
    if (!attachmentRef) throw new GeneralAgentError("UNSUPPORTED_SOURCE", "材料引用无效");
    const { attachment, bytes } = await this.attachments.original(lease.ownerId, lease.sessionId, attachmentRef.id, attachmentRef.revision);
    if (attachment.status !== "ready" || attachment.kind === "image") throw new GeneralAgentError("RESOURCE_NOT_READY", "小说文本尚未解析完成");
    const outline = await this.attachments.outline(lease.ownerId, lease.sessionId, attachment.id, attachment.revision);
    const sections = new Map<string, GeneralSourceDocument["sections"][number]>();
    for (const item of outline.sections) {
      const chapterId = item.span.chapterId ?? `section-${item.ordinal}`;
      const piece = await this.attachments.read(lease.ownerId, lease.sessionId, { attachmentId: attachment.id, revision: attachment.revision,
        cursor: item.span.start, maxChars: item.span.end - item.span.start });
      let section = sections.get(chapterId);
      if (!section) { section = { chapterId, title: item.title, text: "", spans: [] }; sections.set(chapterId, section); }
      section.text += piece.text; section.spans.push(...piece.citations);
    }
    return { ref, filename: attachment.filename, originalBytes: bytes, encoding: attachment.encoding, sections: [...sections.values()] };
  }

  capabilities(lease: GeneralRunLease, input: AgentMessageInput): GeneralCapability[] {
    const promptRefs = selectedPromptReferences(input.capabilityRefs);
    const resumeThinking = (metadata: Record<string, unknown>) => requestThinkingOverride() ?? input.thinking
      ?? (typeof metadata.thinking === "boolean" ? metadata.thinking : undefined);
    const resumable = async (sourceId: string) => {
      const source = await ownedSource(lease.ownerId, sourceId);
      if (source.ownerUserId !== lease.ownerId || !sourceId.startsWith("general-")) throw new GeneralAgentError("FORBIDDEN_RESOURCE", "只能继续本人的通用会话拆书任务", 403);
      const original = await this.store.readExternalExecutionTask(lease.ownerId, "deconstruction", sourceId);
      if (await isDeconstructionExecuting(sourceId)) throw new GeneralAgentError("DECONSTRUCTION_BUSY", "上一轮拆书尚未退出，请等待当前批次停止后继续");
      const state = await readDeconstructionState(sourceId);
      if (!state) throw new GeneralAgentError("NOT_FOUND", "拆书进度不存在", 404);
      if (state.stage === "ready" || state.hasCompleted) throw new GeneralAgentError("REPORT_ALREADY_READY", "拆书报告已经完成，请直接读取已有报告");
      return original;
    };
    return [{ available: true, effect: "read", tool: {
      name: "find_novel_source", label: "查找小说母本",
      description: "用户指定书名时查找母本。references 是已发布、可选择的拆书成果，二创时将其真实 graphId 传给 open_novel_creation.sourceBookIds；sources 是原文来源，用于拆书。多个同名成果先确认，不能虚构编号或把原文来源当已完成拆书。已有附件时优先用附件。",
      parameters: Type.Object({ title: Type.String({ minLength: 1, maxLength: 120 }) }, { additionalProperties: false }),
      execute: async (_id, args) => {
        const title = (args as { title: string }).title.trim().toLocaleLowerCase();
        const sources = (await listSources()).filter(source => (source.ownerUserId === null || source.ownerUserId === lease.ownerId)
          && source.title.toLocaleLowerCase().includes(title)).slice(0, 20);
        return generalTextResult({ references: await findPublishedNovelSources(lease.ownerId, { title }),
          sources: sources.map(source => ({ kind: "source", id: source.sourceId,
            revision: sourceRevision(source), title: source.title, author: source.author, chapterCount: source.chapterCount })) });
      },
    } }, { available: true, effect: "private_write", replaySafe: true, tool: {
      name: "tianwang_deconstruct_source", label: "拆解小说原文",
      description: "对明确的小说附件或母本版本启动专业拆书。source 必须是附件清单或母本引用中的编号，不能用书名代替。只有用户明确要求重新拆解或新建任务时才设置 newAttempt=true，创建独立副本并保留旧成果；默认复用已有任务。继续暂停任务时用 tianwang_resume_deconstruction 继承原范围；scope.full 仅用于用户明确要求全书，不能代替缺省续跑范围。普通聊天、改写和简短文风分析无需此工具。返回等待状态，完成后获得实际拆解结果。",
      parameters: Type.Object({ source: Type.Object({ kind: Type.Union([Type.Literal("attachment"), Type.Literal("source")]), id: Type.String({ minLength: 1 }), revision: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
        scope: Type.Union([Type.Object({ kind: Type.Literal("full") }, { additionalProperties: false }),
          Type.Object({ kind: Type.Literal("chapters"), chapterIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 2000 }) }, { additionalProperties: false })]),
        focus: Type.Optional(Type.String({ maxLength: 4000 })),
        title: Type.Optional(Type.String({ description: "用户指定或原文明确记载的书名；未知时使用文件名。" })),
        author: Type.Optional(Type.String({ description: "用户指定或原文明确记载的作者；未知时留空。" })),
        newAttempt: Type.Optional(Type.Boolean()),
      }, { additionalProperties: false }),
      execute: async (stepKey, args, signal) => {
        const result = await withSourceStoreSignal(signal, () => runGeneralDeconstruction({ ownerId: lease.ownerId, sessionId: lease.sessionId, runId: lease.id, stepKey, signal }, args, {
          loadSource: (ref, options) => this.loadSource(lease, ref, options?.newAttempt),
          findExistingSource: async (ref, sha, analysis) => {
            for (const source of await listSourcesByOriginal(lease.ownerId, sha)) {
              const raw = await readAnalysisFile(source.sourceId, "general-source-trace.json");
              const prior = raw ? JSON.parse(raw) as {
                source?: DeconstructInput["source"]; scope?: DeconstructInput["scope"]; focus?: string;
                chapterMap?: Array<{ number: number; chapterId: string }>;
              } : null;
              if (!prior || (prior.focus?.trim() ?? "") !== (analysis?.focus?.trim() ?? "")) continue;
              // 同一附件原有的试拆→续拆仍使用原任务；跨附件必须核对实际分析范围。
              if (prior.source?.kind === ref.kind && prior.source.id === ref.id && prior.source.revision === ref.revision) return source.sourceId;
              if (prior.scope?.kind === "full" && analysis?.scope.kind === "full") return source.sourceId;
              if (prior.scope?.kind === "chapters" && analysis?.scope.kind === "chapters") {
                const ids = new Set(prior.scope.chapterIds);
                const numbers = (prior.chapterMap ?? []).filter(chapter => ids.has(chapter.chapterId)).map(chapter => chapter.number).sort((a, b) => a - b);
                const requested = [...analysis.chapterNumbers ?? []].sort((a, b) => a - b);
                if (numbers.length === ids.size && numbers.length > 0 && JSON.stringify(numbers) === JSON.stringify(requested)) return source.sourceId;
              }
            }
            return ref.kind === "source" ? ref.id : undefined;
          }, writer: tianwangSourceWriter,
          withRequestLock: (key, execute) => withDeconstructionRequestLock(key, signal, execute),
          readLifecycle: readDeconstructionRecordLifecycle,
          findPublicTemplates: findPublicDeconstructionTemplates,
          withIngestionLock: async (sourceId, ingest) => {
            const execution = await claimDeconstructionExecution(sourceId);
            if (!execution) throw new GeneralAgentError("DECONSTRUCTION_BUSY", "母本正在导入、拆解或删除，请稍后重试");
            try {
              await assertDeconstructionRecordActive(sourceId);
              const state = await readDeconstructionState(sourceId);
              if (state?.stage === "ready" || state?.hasCompleted) throw new GeneralAgentError("REPORT_ALREADY_READY", "拆书报告已经完成，请直接读取已有报告");
              execution.signal.throwIfAborted();
              return await withSourceStoreSignal(execution.signal, ingest);
            } finally { await execution.release(); }
          },
          recordExternal: task => this.store.recordExternalTask(lease, { stepKey, kind: "deconstruction", externalId: task.externalId,
            resourceId: task.sourceId, metadata: { trace: task.trace, model: input.model, thinking: requestThinkingOverride() ?? input.thinking, promptRefs,
              ...(task.operation ? { operation: task.operation } : {}) } }),
          resume: async ({ sourceId, chapterNumbers }) => {
            const original = await resumable(sourceId);
            return withExecutionModel(lease.ownerId, input.model, () => this.runtime.resumeDeconstruction(sourceId, { ...(chapterNumbers ? { chapterNumbers } : (args as DeconstructInput).scope?.kind === "full" ? { remaining: true } : {}),
              workflowId: original.externalId, thinking: resumeThinking(original.metadata), promptRefs: original.metadata.promptRefs as typeof promptRefs | undefined,
              onExecutionStarted: execution => bindExecutionStarted(this.store, lease, stepKey, execution) }));
          },
          existing: async sourceId => {
            const source = await readSourceRow(sourceId);
            if (!source) return null;
            if (source.ownerUserId !== lease.ownerId) throw new GeneralAgentError("FORBIDDEN_RESOURCE", "分析副本不可访问", 403);
            const state = await readDeconstructionState(sourceId);
            if (!state) return null;
            const task = await this.store.readExternalExecutionTask(lease.ownerId, "deconstruction", sourceId).catch(error => {
              if (error instanceof GeneralAgentError && error.code === "EXECUTION_CONTEXT_MISSING") return null;
              throw error;
            });
            return { externalId: task?.externalId ?? sourceId, sourceId, title: state.title, chapterCount: source.chapterCount,
              status: state.stage === "ready" || state.hasCompleted ? "succeeded" : state.stage === "failed" ? "failed" : state.paused ? "paused" : "running" };
          },
          start: async task => { await this.store.readRun(lease); return withExecutionModel(lease.ownerId, input.model,
            () => this.runtime.startSourceDeconstruction({ ...task, thinking: requestThinkingOverride() ?? input.thinking, promptRefs,
              onExecutionStarted: execution => bindExecutionStarted(this.store, lease, stepKey, execution) })); },
        }));
        return generalTextResult({ ...result, status: result.status === "template_available" || result.status === "failed" ? result.status : "waiting_external" });
      },
    } }, { available: true, effect: "private_write", preflight: args => resumable((args as { sourceId: string }).sourceId).then(() => undefined), tool: {
      name: "tianwang_resume_deconstruction", label: "继续拆书",
      description: "用户明确要求继续已暂停或重试失败的拆书任务时使用。sourceId 从原拆书回执读取；使用当前消息所选模型继续执行，同时保留同一原件、已完成进度和原拆书提示词引用。scope=additionalChapters 表示再拆 N 个未分析章节；remaining 表示拆完剩余章节；retry 只重试上次保存范围；不创建新母本，不删除已完成的分析。正在停止的上一批未退出时应等待后再继续。",
      parameters: Type.Object({ sourceId: Type.String({ minLength: 1, maxLength: 256 }),
        scope: Type.Optional(Type.Union([
          Type.Object({ kind: Type.Literal("additionalChapters"), count: Type.Integer({ minimum: 1, maximum: 2000 }) }, { additionalProperties: false }),
          Type.Object({ kind: Type.Literal("remaining") }, { additionalProperties: false }),
          Type.Object({ kind: Type.Literal("retry") }, { additionalProperties: false }),
        ])),
      }, { additionalProperties: false }),
      execute: async (stepKey, args, signal) => {
        const sourceId = (args as { sourceId: string }).sourceId;
        const original = await resumable(sourceId);
        const thinking = resumeThinking(original.metadata);
        signal?.throwIfAborted();
        await this.store.recordExternalTask(lease, { stepKey, kind: "deconstruction", resourceId: sourceId,
          externalId: `general-resume-${createHash("sha256").update(`${lease.id}:${stepKey}`).digest("hex").slice(0, 40)}`,
          metadata: { trace: original.metadata.trace, model: input.model, thinking, promptRefs: original.metadata.promptRefs, operation: "resume" } });
        signal?.throwIfAborted(); await this.store.readRun(lease);
        const scope = (args as { scope?: { kind: string; count?: number } }).scope;
        const savedRefs = original.metadata.promptRefs as typeof promptRefs | undefined;
        const resumeScope = scope?.kind === "additionalChapters" ? { additionalChapters: scope.count }
          : scope?.kind === "remaining" ? { remaining: true } : undefined;
        const resumed = await withExecutionModel(lease.ownerId, input.model, () => this.runtime.resumeDeconstruction(sourceId, { ...resumeScope, workflowId: original.externalId, thinking,
          ...(savedRefs?.length ? { promptRefs: savedRefs } : {}),
          onExecutionStarted: execution => bindExecutionStarted(this.store, lease, stepKey, execution) }));
        return generalTextResult({ status: "waiting_external", sourceId, trace: original.metadata.trace, resumed: resumed !== false,
          summary: resumed === false ? "上一轮尚未退出，继续核实拆书状态" : "已从保存的原文和进度继续拆书" });
      },
    } }];
  }

  async observe(run: GeneralRun, task: GeneralExternalTask): Promise<GeneralExternalObservation | null> {
    if (task.kind !== "deconstruction") return null;
    const lifecycle = await readDeconstructionRecordLifecycle(task.resourceId);
    if (lifecycle?.deletedAt || lifecycle?.purgeState) return {
      state: "cancelled", summary: lifecycle.purgeState ? "拆书记录已永久删除" : "拆书记录已删除，可在已删除列表恢复",
      receipt: generalTextResult({ status: "cancelled", sourceId: task.resourceId, deleted: true }),
    };
    const source = await readSourceRow(task.resourceId);
    if (!source || source.ownerUserId !== run.ownerId) return null;
    const executionId = task.metadata.executionId;
    if (typeof executionId === "string" && executionId.length > 0) {
      // Attribute terminal receipts to this General dispatch. A later REST resume
      // may have changed the source's live stage and must not rewrite this run's result.
      const execution = await readDeconstructionExecution(task.resourceId, executionId).catch(() => null);
      if (execution?.status === "failed") return {
        state: "failed", summary: "本轮拆书未完成",
        receipt: generalTextResult({ status: "failed", sourceId: task.resourceId, execution, trace: task.metadata.trace,
          failedStage: execution.operation?.stage ?? null,
          failedReason: execution.operation?.detail ?? execution.operation?.label ?? "本轮拆书未完成",
          analyzedChapters: null, totalChapters: null,
          resultUrl: `/deconstruction/${encodeURIComponent(task.resourceId)}`,
          message: PRESERVED_RESULTS_MESSAGE,
          resumable: true }),
      };
      if (execution?.status === "completed") {
        const current = await readDeconstructionState(task.resourceId).catch(() => null);
        const report = current?.stage === "ready" || current?.hasCompleted
          ? await this.runtime.readDeconstruction(task.resourceId).catch(() => null) : null;
        const analyzedChapters = report?.scopeChapters ?? null;
        const totalChapters = report?.bookChapters ?? null;
        return {
          state: run.cancelRequested ? "cancelled" : "succeeded",
          summary: run.cancelRequested ? "本轮拆书已停止，执行结果已保留" : "本轮拆书已完成",
          receipt: generalTextResult({ status: "succeeded", sourceId: task.resourceId, execution, trace: task.metadata.trace,
            ...(report ? { report } : {}), analyzedChapters, totalChapters,
            resultUrl: `/deconstruction/${encodeURIComponent(task.resourceId)}`,
            message: PRESERVED_RESULTS_MESSAGE }),
        };
      }
      if (execution?.status === "partial") {
        const paused = typeof execution.paused === "boolean" ? execution.paused : null;
        return {
          state: run.cancelRequested ? "cancelled" : "succeeded",
          summary: run.cancelRequested ? "本轮拆书已停止，部分进度已保留" : paused ? "用户已暂停拆书，已完成进度保留，等待用户继续" : "本轮拆书部分执行结束，已完成进度保留",
          receipt: generalTextResult({ status: "partial", paused, sourceId: task.resourceId, execution, trace: task.metadata.trace,
            analyzedChapters: null, totalChapters: null,
            resultUrl: `/deconstruction/${encodeURIComponent(task.resourceId)}`,
            message: PRESERVED_RESULTS_MESSAGE,
            resumable: true }),
        };
      }
      if (run.cancelRequested && execution?.status === "running") {
        const paused = await this.runtime.pauseDeconstruction(task.resourceId, executionId);
        return { state: "running", summary: paused
          ? "正在完成当前批次并停止拆书" : "正在核实本轮拆书执行状态" };
      }
      // A linked run is authoritative for this General task. If its execution is
      // still active or cannot be read, do not substitute the book's later global
      // state, which may belong to an independent REST execution.
      return { state: "running", summary: "正在核实本轮拆书执行状态" };
    }
    let state = await readDeconstructionState(task.resourceId);
    if (!state) return null; // Identity was recorded, but dispatch cannot yet be proved.
    const savedProgress = () => ({
      analyzedChapters: state?.scopeChapters ?? null,
      totalChapters: state?.bookChapters ?? source.chapterCount,
      resultUrl: `/deconstruction/${encodeURIComponent(task.resourceId)}`,
      message: PRESERVED_RESULTS_MESSAGE,
    });
    if (state.stage === "ready" || state.hasCompleted) {
      const report = await this.runtime.readDeconstruction(task.resourceId);
      if (!report) return null;
      return { state: "succeeded", summary: "拆书报告已就绪",
        receipt: generalTextResult({ status: "succeeded", sourceId: task.resourceId, report, trace: task.metadata.trace }) };
    }
    if (run.cancelRequested && state.stage !== "failed") {
      await this.runtime.pauseDeconstruction(task.resourceId);
      state = await readDeconstructionState(task.resourceId);
      if (!state) return null;
      if (state.paused && !await isDeconstructionExecuting(task.resourceId)) return {
        state: "cancelled", summary: "拆书已暂停，原文和已完成进度保留",
        receipt: generalTextResult({ status: "cancelled", sourceId: task.resourceId, trace: task.metadata.trace, stage: state.stage, ...savedProgress(), resumable: true }),
      };
      return { state: "running", summary: "正在完成当前批次并停止拆书" };
    }
    if (state.stage === "failed" && task.metadata.operation === "resume" && await isDeconstructionExecuting(task.resourceId)) return {
      state: "running", summary: "正在恢复拆书执行环境，保留上一轮失败信息供追溯",
    };
    if (state.paused) {
      if (await isDeconstructionExecuting(task.resourceId)) return { state: "running", summary: "正在完成当前批次并暂停拆书" };
      return { state: "succeeded", summary: "用户已暂停拆书，原文和进度保留，等待用户继续",
        receipt: generalTextResult({ status: "partial", paused: true, sourceId: task.resourceId, stage: state.stage, trace: task.metadata.trace, ...savedProgress(), resumable: true }) };
    }
    if (state.stage === "failed") return { state: "failed", summary: state.failedReason || "拆书未完成，请查看失败阶段后重试",
      receipt: generalTextResult({ status: "failed", sourceId: task.resourceId, stage: state.failedStage,
        failedStage: state.failedStage, failedReason: state.failedReason, ...savedProgress(), trace: task.metadata.trace }) };
    return { state: "running", summary: state.paused ? "拆书已暂停，可从保留进度继续" : `正在拆书：${state.masterName ?? state.stage} ${state.stageDone}/${state.stageTotal}` };
  }
}
