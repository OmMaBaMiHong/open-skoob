import { generalTextResult, type AgentMessageInput, type DelegatedTaskSpec, type GeneralCapability, type SkoobNativeModel } from "@skoob/core";
import { delegationContinuationRef, GeneralAgentStore, subtaskDigest, type AgentSubtask, type GeneralRunLease, type GeneralRun,
  type GeneralExternalTask, type GeneralExternalObservation } from "@skoob/core/db";
import { buildDelegatedTaskSpec } from "./context.js";
import { createReadToolHost } from "./tool-host.js";
import { createDelegationTool } from "./tools.js";
import type { DelegationService } from "./service.js";
import { resolveNativeRequestOptions } from "./request-options.js";

export interface GeneralDelegationOptions {
  lease: GeneralRunLease; input: AgentMessageInput; capabilities: GeneralCapability[];
  service: DelegationService; store: GeneralAgentStore;
  selected: { service: string; model: SkoobNativeModel; apiKey: string };
  context: string; resourceRefs: { id: string; revision: number }[];
  assertCapabilityRefsActive?: (refs: AgentMessageInput["capabilityRefs"]) => Promise<string>;
  /** Original pi Agent uses model.provider for the platform capability lookup. */
  parentProvider?: string;
  assertOwnerActive?: () => Promise<void>;
}
const attachmentTools = new Set(["read_attachment", "search_attachment", "get_document_outline"]);
type GeneralContinuationParent = Extract<DelegatedTaskSpec["parent"], { kind: "general" }>;
const reportOutputSchema = { type: "string", minLength: 1 };

function attachmentRefs(spec: DelegatedTaskSpec): { id: string; revision: number }[] {
  const refs = spec.context.evidence.map(evidence => {
    const match = /^attachment:(.+):(\d+)$/u.exec(evidence.ref);
    if (!match || evidence.revision !== match[2]) throw new Error("SUBTASK_RESOURCE_CONTEXT_UNSUPPORTED");
    return { id: match[1]!, revision: Number(match[2]) };
  });
  return refs.sort((a, b) => a.id.localeCompare(b.id) || a.revision - b.revision);
}

function sameGeneralParent(parent: DelegatedTaskSpec["parent"], run: GeneralRun, stepKey: string): boolean {
  return parent.kind === "general" && parent.sessionId === run.sessionId && parent.runId === run.id && parent.stepKey === stepKey;
}

function createReadHost(capabilities: GeneralCapability[], ownerId: string, refs: { id: string; revision: number }[],
  allowedToolNames: string[], assertActive: () => Promise<void>) {
  return createReadToolHost(capabilities, { ownerId, assertActive,
    allowedResourceIds: refs.map(ref => ref.id), allowedToolNames });
}

async function reauthorizeInputs(options: GeneralDelegationOptions, refs: { id: string; revision: number }[],
  capabilityRefs: AgentMessageInput["capabilityRefs"]): Promise<string> {
  const availableRefs = new Set(options.resourceRefs.map(ref => `${ref.id}:${ref.revision}`));
  if (refs.some(ref => !availableRefs.has(`${ref.id}:${ref.revision}`))) throw new Error("SUBTASK_RESOURCE_REVISION_MISMATCH");
  if (refs.length) {
    const capability = options.capabilities.find(item => item.tool.name === "read_attachment" && item.available && item.effect === "read");
    if (!capability) throw new Error("SUBTASK_TOOL_NOT_ALLOWED");
    for (const ref of refs) {
      const args = { attachmentId: ref.id, revision: ref.revision };
      const resolved = await capability.resources?.(args) ?? [];
      if (!resolved.some(resource => resource.id === ref.id && resource.accessible)) throw new Error("SUBTASK_RESOURCE_SCOPE_MISMATCH");
      await capability.preflight?.(args);
    }
  }
  if (capabilityRefs.length) {
    if (!options.assertCapabilityRefsActive) throw new Error("SUBTASK_CAPABILITY_REAUTH_UNAVAILABLE");
    return options.assertCapabilityRefsActive(capabilityRefs);
  }
  return "";
}

function persistedCapabilityRefs(value: unknown): AgentMessageInput["capabilityRefs"] {
  if (!Array.isArray(value) || value.some(ref => !ref || typeof ref !== "object"
    || Object.keys(ref).sort().join(",") !== "id,kind"
    || typeof (ref as Record<string, unknown>).kind !== "string" || !(ref as Record<string, string>).kind.trim()
    || typeof (ref as Record<string, unknown>).id !== "string" || !(ref as Record<string, string>).id.trim())) {
    throw new Error("SUBTASK_CAPABILITY_REFS_INVALID");
  }
  return value as AgentMessageInput["capabilityRefs"];
}

function frozenParentContext(task: AgentSubtask): { parentContext: string; userInput: unknown } {
  let frozen: unknown;
  try { frozen = JSON.parse(task.contextPacket?.protectedInput.content ?? ""); }
  catch { throw new Error("SUBTASK_ORIGINAL_INPUT_UNVERIFIABLE"); }
  if (!frozen || typeof frozen !== "object" || !Array.isArray((frozen as Record<string, unknown>).userInput)
    || typeof (frozen as Record<string, unknown>).parentContext !== "string") {
    throw new Error("SUBTASK_ORIGINAL_INPUT_UNVERIFIABLE");
  }
  return { parentContext: (frozen as { parentContext: string }).parentContext, userInput: (frozen as { userInput: unknown[] }).userInput };
}

function assertLegacyFrozenInput(frozen: { userInput: unknown }, input: AgentMessageInput): void {
  if (!Array.isArray(frozen.userInput) || subtaskDigest(frozen.userInput) !== subtaskDigest(input.parts)) {
    throw new Error("SUBTASK_ORIGINAL_INPUT_UNVERIFIABLE");
  }
}

function assertFrozenCapabilityContext(parentContext: string, resolvedContext: string): void {
  const marker = "\n\n用户选定的资料引用：\n";
  if (resolvedContext) {
    if (!parentContext.endsWith(`${marker}${resolvedContext}`)) throw new Error("SUBTASK_CAPABILITY_CONTEXT_MISMATCH");
  } else if (parentContext.includes(marker)) {
    throw new Error("SUBTASK_CAPABILITY_CONTEXT_MISMATCH");
  }
}

/**
 * 续跑前置校验里"材料/授权验不过"的错误码：不再硬拒，自动按原任务目标新开任务重跑。
 * 身份类校验（属主、会话归属）不在名单里，照常抛出；派发之后才出现的
 * SUBTASK_CONTINUATION_MISMATCH / _STALE 也不在——那时续跑可能已经起跑，重开会双跑。
 */
const RESUME_FALLBACK_CODES = new Set([
  "SUBTASK_PARENT_MISMATCH", "SUBTASK_RESUME_CHECKPOINT_REQUIRED", "SUBTASK_RESUME_NOT_ELIGIBLE",
  "SUBTASK_SOURCE_MESSAGE_UNVERIFIABLE", "SUBTASK_CONTINUATION_HISTORY_UNVERIFIABLE", "SUBTASK_CONTINUATION_REQUIRES_NEW_USER_MESSAGE",
  "SUBTASK_RESOURCE_REVISION_MISMATCH", "SUBTASK_RESOURCE_SCOPE_MISMATCH", "SUBTASK_TOOL_NOT_ALLOWED",
  "SUBTASK_CAPABILITY_REAUTH_UNAVAILABLE", "SUBTASK_CAPABILITY_REFS_INVALID", "SUBTASK_ORIGINAL_INPUT_UNVERIFIABLE",
  "SUBTASK_CAPABILITY_CONTEXT_MISMATCH", "SUBTASK_TOOL_SCOPE_MISMATCH",
]);

export function createGeneralDelegationCapability(options: GeneralDelegationOptions): GeneralCapability {
  const { lease, input, store, service, selected } = options;
  const context = JSON.stringify({ parentContext: options.context, userInput: input.parts });
  const refs = [...options.resourceRefs].sort((a, b) => a.id.localeCompare(b.id) || a.revision - b.revision);
  const capabilities = options.capabilities.map(capability => !attachmentTools.has(capability.tool.name) ? capability : {
    ...capability,
    preflight: async (raw: unknown) => {
      const args = raw as { attachmentId: string; revision: number };
      if (!refs.some(ref => ref.id === args.attachmentId && ref.revision === args.revision)) throw new Error("SUBTASK_RESOURCE_REVISION_MISMATCH");
      await capability.preflight?.(raw);
    },
  });
  return { available: true, effect: "private_write", replaySafe: false, tool: createDelegationTool({
    execute: async (callId, raw, signal) => {
      signal?.throwIfAborted();
      const args = raw as { objective?: string; resumeTaskId?: string };
      const argumentKeys = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.keys(raw) : [];
      if (argumentKeys.length !== 1 || !["objective", "resumeTaskId"].includes(argumentKeys[0]!)) throw new Error("SUBTASK_ARGUMENTS_INVALID");
      if (argumentKeys[0] === "objective" && (typeof args.objective !== "string" || !args.objective.trim())
        || argumentKeys[0] === "resumeTaskId" && (typeof args.resumeTaskId !== "string" || !args.resumeTaskId.trim())) {
        throw new Error("SUBTASK_ARGUMENTS_INVALID");
      }
      const model = { ...selected.model, requestOptions: resolveNativeRequestOptions({ ...selected, service: options.parentProvider ?? selected.service, node: "agent.general" }) };
      let linkedTaskId: string | undefined;
      const continuationParent: GeneralContinuationParent = { kind: "general", sessionId: lease.sessionId, runId: lease.id, stepKey: callId };
      const assertActive = async () => {
        await options.assertOwnerActive?.();
        if (linkedTaskId) await store.assertExternalDispatchActive(lease.ownerId, lease.id, linkedTaskId);
        else await store.readRun(lease);
      };
      let hostContext = context;
      let refs = [...options.resourceRefs].sort((a, b) => a.id.localeCompare(b.id) || a.revision - b.revision);
      let allowedToolNames = ["web_search", "fetch_url", ...(refs.length ? [...attachmentTools] : [])];
      let resumeFallbackInstruction: string | undefined;
      if (args.resumeTaskId) try {
        const links = await store.readSessionExternalTasks(lease.ownerId, lease.sessionId, args.resumeTaskId);
        if (!links.length) throw new Error("SUBTASK_PARENT_MISMATCH");
        const task = await service.result(lease.ownerId, args.resumeTaskId);
        const parent = task.spec.parent;
        if (task.id !== args.resumeTaskId || task.ownerId !== lease.ownerId || parent.kind !== "general"
          || parent.sessionId !== lease.sessionId || !task.contextPacket || !task.rootBudgetId) throw new Error("SUBTASK_PARENT_MISMATCH");
        const origin = links.find(link => link.run.id === parent.runId && link.run.sessionId === parent.sessionId
          && link.task.stepKey === parent.stepKey && link.task.resourceId === task.id
          && link.task.metadata.inputDigest === task.spec.inputDigest
          && link.task.metadata.modelBindingId === task.spec.modelBindingId);
        if (!origin) throw new Error("SUBTASK_PARENT_MISMATCH");
        if (origin.input.sessionId !== lease.sessionId) throw new Error("SUBTASK_PARENT_MISMATCH");
        if (task.status === "queued" || task.status === "running") {
          await assertActive();
          const originLink = { sessionId: origin.run.sessionId, runId: origin.run.id,
            stepKey: origin.task.stepKey, callId: origin.task.callId };
          await store.recordExternalTask(lease, { stepKey: callId, kind: "agent_subtask", externalId: task.id, resourceId: task.id,
            metadata: { inputDigest: task.spec.inputDigest, modelBindingId: task.spec.modelBindingId,
              observationOnly: true, originParent: task.spec.parent, originLink } });
          linkedTaskId = task.id;
          const cancelling = task.cancelRequested || origin.task.state === "cancelled" || origin.run.cancelRequested
            || origin.run.status === "cancelled" || origin.run.status === "cancelling";
          return generalTextResult({ status: "waiting_external", taskId: task.id,
            summary: cancelling ? "已有资料核对任务正在取消，等待取消结果" : "已有资料核对任务仍在处理中，等待结果" });
        }
        if (origin.task.state === "cancelled" || origin.run.cancelRequested
          || origin.run.status === "cancelled" || origin.run.status === "cancelling") throw new Error("SUBTASK_PARENT_MISMATCH");
        const continuationRef = delegationContinuationRef(task.id, continuationParent);
        const checkpointRef = task.result?.nativeSessionRef;
        if (!checkpointRef) throw new Error("SUBTASK_RESUME_CHECKPOINT_REQUIRED");
        const priorContinuation = await service.store.readContinuation(lease.ownerId, task.id, continuationRef);
        const sameAuthorizedReplay = Boolean(priorContinuation && priorContinuation.epoch === task.epoch
          && subtaskDigest(priorContinuation.parent) === subtaskDigest(continuationParent) && !task.cancelRequested);
        const alreadyCompleted = task.status === "completed" && task.deliveryStage === "consumed" && !task.cancelRequested;
        if (!sameAuthorizedReplay && !alreadyCompleted && (task.cancelRequested || task.deliveryStage === "consumed"
          || !["partial", "failed", "needs_input", "uncertain"].includes(task.status))) {
          throw new Error("SUBTASK_RESUME_NOT_ELIGIBLE");
        }
        refs = attachmentRefs(task.spec);
        const hasFrozenRefs = Object.hasOwn(origin.task.metadata, "capabilityRefs");
        const hasSourceMessageId = Object.hasOwn(origin.task.metadata, "sourceMessageId");
        const frozen = frozenParentContext(task);
        if (!hasFrozenRefs || !hasSourceMessageId) assertLegacyFrozenInput(frozen, origin.input);
        const capabilityRefs = hasFrozenRefs
          ? persistedCapabilityRefs(origin.task.metadata.capabilityRefs)
          : origin.input.capabilityRefs;
        const sourceMessageId = hasSourceMessageId ? origin.task.metadata.sourceMessageId : origin.input.messageId;
        if (typeof sourceMessageId !== "string" || !sourceMessageId.trim()) throw new Error("SUBTASK_SOURCE_MESSAGE_UNVERIFIABLE");
        const resolvedContext = await reauthorizeInputs(options, refs, capabilityRefs);
        assertFrozenCapabilityContext(frozen.parentContext, resolvedContext);
        const authorizedMessageIds = new Set([sourceMessageId]);
        for (const authorization of await service.store.listContinuations(lease.ownerId, task.id)) {
          const authorizedParent = authorization.parent;
          if (authorizedParent.kind !== "general" || authorizedParent.sessionId !== lease.sessionId
            || authorization.epoch > task.epoch || authorization.ref !== delegationContinuationRef(task.id, authorizedParent)) {
            throw new Error("SUBTASK_CONTINUATION_HISTORY_UNVERIFIABLE");
          }
          const priorLink = links.find(link => link.run.id === authorizedParent.runId && link.run.sessionId === authorizedParent.sessionId
            && link.task.stepKey === authorizedParent.stepKey && link.task.metadata.continuationRef === authorization.ref
            && subtaskDigest(link.task.metadata.originParent) === subtaskDigest(task.spec.parent));
          const priorMessageId = priorLink?.task.metadata.sourceMessageId;
          if (!priorLink || typeof priorMessageId !== "string" || !priorMessageId.trim()) {
            throw new Error("SUBTASK_CONTINUATION_HISTORY_UNVERIFIABLE");
          }
          authorizedMessageIds.add(priorMessageId);
        }
        if (!sameAuthorizedReplay) {
          for (const authorizedMessageId of authorizedMessageIds) {
            if (!await store.isLaterUserMessage(lease.ownerId, lease.sessionId, authorizedMessageId, input.messageId)) {
              throw new Error("SUBTASK_CONTINUATION_REQUIRES_NEW_USER_MESSAGE");
            }
          }
        }
        hostContext = task.contextPacket.protectedInput.content;
        allowedToolNames = task.spec.context.allowedToolNames.map(name => {
          if (!name.startsWith("skoob_")) throw new Error("SUBTASK_TOOL_SCOPE_MISMATCH");
          return name.slice("skoob_".length);
        });
        if (alreadyCompleted) {
          await assertActive();
          return generalTextResult({ status: "succeeded",
            summary: "这项资料核对已经完成，没有再次派发。可继续使用已保存的结果；如需新的核对目标，请用 objective 创建新任务。" });
        }
        const host = createReadHost(capabilities, lease.ownerId, refs, allowedToolNames, assertActive);
        const originLink = { sessionId: origin.run.sessionId, runId: origin.run.id, stepKey: origin.task.stepKey, callId: origin.task.callId };
        const port = service.bind({ ownerId: lease.ownerId, ...selected, model, tools: host.tools, context: hostContext,
          outputSchema: reportOutputSchema, continuationParent, assertActive, invoke: host.invoke, replaySafeReads: host.replaySafeReads,
          validateResult: value => { if (typeof value !== "string" || !value.trim()) throw new Error("SUBTASK_REPORT_EMPTY"); },
          beforeStart: async continued => {
            signal?.throwIfAborted();
            await store.recordExternalTask(lease, { stepKey: callId, kind: "agent_subtask", externalId: continued.id, resourceId: task.id,
              metadata: { inputDigest: task.spec.inputDigest, modelBindingId: task.spec.modelBindingId, continuationRef,
                originParent: task.spec.parent, originLink, sourceMessageId: input.messageId, capabilityRefs } });
            linkedTaskId = continued.id;
          },
        });
        const started = await port.startResume(task.spec, checkpointRef);
        if (started.taskId !== task.id || started.continuationRef !== continuationRef) throw new Error("SUBTASK_CONTINUATION_MISMATCH");
        const continued = await service.result(lease.ownerId, started.taskId);
        if (continued.epoch !== started.executionEpoch) throw new Error("SUBTASK_CONTINUATION_STALE");
        return generalTextResult({ status: "waiting_external", taskId: started.taskId, summary: "资料核对续跑中，完成后继续当前任务" });
      } catch (error) {
        // 验不过不再硬拒：已结束的旧任务按原目标和当前授权材料自动重跑。
        if (signal?.aborted || !(error instanceof Error) || !RESUME_FALLBACK_CODES.has(error.message)) throw error;
        const stale = await service.result(lease.ownerId, args.resumeTaskId!).catch(error => {
          if (error instanceof Error && error.message.startsWith("NOT_FOUND:")) return undefined;
          throw error;
        });
        if (!stale) {
          return generalTextResult({ status: "succeeded",
            summary: "要继续的核对任务不存在或已失效，请用 objective 描述核对目标重新发起。" });
        }
        if (stale.ownerId !== lease.ownerId) throw new Error("SUBTASK_PARENT_MISMATCH");
        if (stale.status === "queued" || stale.status === "running") {
          return generalTextResult({ status: "succeeded", taskId: stale.id,
            summary: "已有资料核对任务仍在处理中，本轮没有重复派发；请在原会话查看进度，或稍后用 objective 发起独立核对。" });
        }
        console.log(`[委派] ${stale.id}：续跑前置校验未过（${error.message}），自动按原目标新开任务`);
        resumeFallbackInstruction = stale.spec.instruction;
        // 旧附件映射到当前会话仍在场的最新版本；不可访问的材料要明确留在受保护上下文中。
        const available = new Map(options.resourceRefs.map(ref => [ref.id, ref.revision]));
        const oldRefs = attachmentRefs(stale.spec);
        const missingRefs = oldRefs.filter(ref => !available.has(ref.id));
        refs = oldRefs.flatMap(ref => {
          const revision = available.get(ref.id);
          return revision === undefined ? [] : [{ id: ref.id, revision }];
        }).sort((a, b) => a.id.localeCompare(b.id) || a.revision - b.revision);
        allowedToolNames = ["web_search", "fetch_url", ...(refs.length ? [...attachmentTools] : [])];
        hostContext = context;
        if (missingRefs.length) {
          const missingList = missingRefs.map(ref => `attachment:${ref.id}:${ref.revision}`).join("、");
          const limit = `本次无法访问原附件：${missingList}。必须说明这些材料无法核实，不得声称已检查；继续使用当前仍获授权的材料和公开资料完成可核实部分。`;
          resumeFallbackInstruction = `${stale.spec.instruction}\n\n核验限制：${limit}`;
          hostContext = JSON.stringify({ ...(JSON.parse(context) as Record<string, unknown>),
            continuationLimits: { missingAttachments: missingRefs, instruction: limit } });
        }
      }
      const host = createReadHost(capabilities, lease.ownerId, refs, allowedToolNames, assertActive);
      const { spec } = buildDelegatedTaskSpec({
        parent: continuationParent,
        context: { ownerId: lease.ownerId, audience: { kind: "author" },
          constraints: ["仅核对授权资料；保留原文引用和不确定项；写作与拆书交回父任务"],
          // These are immutable version-reference digests, not claims to have hashed source bytes.
          evidence: refs.map(ref => ({ ref: `attachment:${ref.id}:${ref.revision}`, revision: String(ref.revision), digest: subtaskDigest(ref), required: false })),
        },
        purpose: "research", instruction: args.objective ?? resumeFallbackInstruction!,
        systemPrompt: "你是 Skoob 的资料核对助手。只处理当前委派目标，使用授权只读工具。交付一份非空纯文本报告，包含核对结论、来源引用与未确认事项，通过 yield 提交字符串。不要声称完成父任务的写作或拆书。",
        outputContract: "general-research-text-v2", budgetRef: `general:${lease.id}`,
        selectedModel: { ...selected, model }, tools: host.tools,
        inputs: { capabilityRefs: input.capabilityRefs, resourceRefs: refs, context: hostContext },
        promptVersion: "general-research-v2", toolContractVersion: "general-read-v1",
      });
      const port = service.bind({ ownerId: lease.ownerId, ...selected, model, tools: host.tools, context: hostContext,
        outputSchema: reportOutputSchema, assertActive, invoke: host.invoke, replaySafeReads: host.replaySafeReads,
        validateResult: value => {
          if (typeof value !== "string" || !value.trim()) throw new Error("SUBTASK_REPORT_EMPTY");
        },
        beforeStart: async task => {
          signal?.throwIfAborted();
          await store.recordExternalTask(lease, { stepKey: callId, kind: "agent_subtask", externalId: task.id, resourceId: task.id,
            metadata: { inputDigest: task.spec.inputDigest, modelBindingId: task.spec.modelBindingId,
              sourceMessageId: input.messageId, capabilityRefs: input.capabilityRefs } });
          linkedTaskId = task.id;
        },
      });
      const started = await port.start(spec);
      return generalTextResult({ status: "waiting_external", taskId: started.taskId, summary: "资料核对中，完成后继续原任务" });
    },
  }) };
}

async function linkedTask(run: GeneralRun, external: GeneralExternalTask, service: DelegationService): Promise<AgentSubtask> {
  const task = await service.result(run.ownerId, external.externalId);
  const parent = task.spec.parent;
  const continuationRef = external.metadata.continuationRef;
  if (parent.kind !== "general" || parent.sessionId !== run.sessionId || task.spec.inputDigest !== external.metadata.inputDigest
    || task.spec.modelBindingId !== external.metadata.modelBindingId || external.resourceId !== task.id || external.externalId !== task.id) {
    throw new Error("SUBTASK_PARENT_MISMATCH");
  }
  if (typeof continuationRef === "string") {
    const authorization = await service.store.readContinuation(run.ownerId, task.id, continuationRef);
    const currentParent = { kind: "general", sessionId: run.sessionId, runId: run.id, stepKey: external.stepKey };
    if (!authorization || authorization.epoch !== task.epoch || subtaskDigest(authorization.parent) !== subtaskDigest(currentParent)
      || subtaskDigest(external.metadata.originParent) !== subtaskDigest(parent)) throw new Error("SUBTASK_CONTINUATION_PARENT_MISMATCH");
    const originLink = external.metadata.originLink as { sessionId?: unknown; runId?: unknown; stepKey?: unknown; callId?: unknown } | undefined;
    if (!originLink || originLink.sessionId !== parent.sessionId || originLink.runId !== parent.runId || originLink.stepKey !== parent.stepKey
      || typeof originLink.callId !== "string") throw new Error("SUBTASK_PARENT_MISMATCH");
  } else if (external.metadata.observationOnly === true) {
    const originLink = external.metadata.originLink as { sessionId?: unknown; runId?: unknown; stepKey?: unknown; callId?: unknown } | undefined;
    if (!originLink || originLink.sessionId !== parent.sessionId || originLink.runId !== parent.runId
      || originLink.stepKey !== parent.stepKey || typeof originLink.callId !== "string"
      || !external.metadata.originParent || typeof external.metadata.originParent !== "object"
      || subtaskDigest(external.metadata.originParent) !== subtaskDigest(parent)) throw new Error("SUBTASK_PARENT_MISMATCH");
    const links = await new GeneralAgentStore(service.store.pool).readSessionExternalTasks(run.ownerId, run.sessionId, task.id);
    const origin = links.find(link => link.run.id === originLink.runId && link.run.sessionId === originLink.sessionId
      && link.task.stepKey === originLink.stepKey && link.task.callId === originLink.callId);
    if (!origin || !sameGeneralParent(parent, origin.run, origin.task.stepKey) || origin.task.resourceId !== task.id
      || origin.task.metadata.inputDigest !== task.spec.inputDigest
      || origin.task.metadata.modelBindingId !== task.spec.modelBindingId) throw new Error("SUBTASK_PARENT_MISMATCH");
  } else if (!sameGeneralParent(parent, run, external.stepKey)) throw new Error("SUBTASK_PARENT_MISMATCH");
  return task;
}

export async function observeDelegatedTask(run: GeneralRun, external: GeneralExternalTask, service: DelegationService): Promise<GeneralExternalObservation | null> {
  if (external.kind !== "agent_subtask") return null;
  let task = await linkedTask(run, external, service);
  if (run.cancelRequested) {
    if (external.metadata.observationOnly === true) {
      const summary = "已停止本轮进度观察，原资料核对任务继续执行";
      return { state: "cancelled", summary,
        receipt: generalTextResult({ taskId: task.id, status: "cancelled", summary }) };
    }
    await service.cancel(run.ownerId, task.id, "父任务已取消");
    task = await linkedTask(run, external, service);
  }
  if (task.status === "queued" || task.status === "running") {
    const raw = await service.store.latestProgress(run.ownerId, task.id);
    const progress = raw && typeof raw === "object" ? raw as Record<string, unknown> : undefined;
    const labels: Record<string, string> = { skoob_web_search: "正在查找公开资料", skoob_fetch_url: "正在核对网页原文",
      skoob_read_attachment: "正在核对附件原文", skoob_search_attachment: "正在检索附件资料", skoob_get_document_outline: "正在查看附件目录" };
    const label = progress && typeof progress.currentTool === "string" && Object.hasOwn(labels, progress.currentTool)
      ? labels[progress.currentTool] : "资料核对中";
    const counters = progress && typeof progress.requests === "number" && Number.isSafeInteger(progress.requests) && progress.requests >= 0
      && typeof progress.tokens === "number" && Number.isSafeInteger(progress.tokens) && progress.tokens >= 0 ? ` · ${progress.requests} 次模型请求 · ${progress.tokens} tokens` : "";
    return { state: "running", summary: label + counters };
  }
  const state = task.status === "completed" ? "succeeded" : task.status === "cancelled" ? "cancelled" : "failed";
  const summary = state === "succeeded" ? "资料核对完成，继续原任务" : state === "cancelled" ? "资料核对已取消" : "资料核对未完整完成，已保留交稿与用量";
  return { state, summary, receipt: generalTextResult({ taskId: task.id, status: task.status, summary,
    value: task.result?.value ?? null, usage: task.result?.usage ?? [],
    finishReason: task.result?.finishReason ?? "result_uncertain",
    executionEpoch: task.epoch, ...(typeof external.metadata.continuationRef === "string" ? { continuationRef: external.metadata.continuationRef } : {}),
    evidenceRefs: task.spec.context.evidence.map(evidence => evidence.ref),
  }) };
}

/** Invoke only after the original General checkpoint accepted this exact observation. */
export async function acknowledgeDelegatedTask(run: GeneralRun, external: GeneralExternalTask, observation: GeneralExternalObservation, service: DelegationService): Promise<void> {
  if (external.kind !== "agent_subtask" || observation.state !== "succeeded") return;
  const task = await linkedTask(run, external, service);
  const continuationRef = external.metadata.continuationRef;
  if (typeof continuationRef === "string") {
    const parent = { kind: "general" as const, sessionId: run.sessionId, runId: run.id, stepKey: external.stepKey };
    await service.store.consumedContinuation(run.ownerId, task.id, task.spec.inputDigest, continuationRef, parent);
  } else if (external.metadata.observationOnly !== true) {
    await service.store.consumed(run.ownerId, task.id, task.spec.inputDigest, `general:${run.id}:${external.stepKey}`);
  }
}
