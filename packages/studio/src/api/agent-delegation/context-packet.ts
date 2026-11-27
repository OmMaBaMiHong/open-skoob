import { ContextPacketSchema, type ContextPacket, type DelegatedTaskSpec, type NativeSubtaskRequest } from "@skoob/core";
import { subtaskDigest, delegatedChildId, type AgentSubtaskLease, type MemoryReadSnapshot } from "@skoob/core/db";
import { renderContextSections } from "@skoob/memory/context";

/** The original business parent fixes sharing. A model-supplied budgetRef never selects a root. */
export function delegationRootKey(spec: DelegatedTaskSpec): string {
  const parent = spec.parent;
  if (parent.kind === "subtask") throw new Error("SUBTASK_PARENT_LEASE_REQUIRED");
  const root = parent.kind === "general" ? { kind: parent.kind, sessionId: parent.sessionId, runId: parent.runId }
    : parent.kind === "book-chat" ? { kind: parent.kind, sessionId: parent.sessionId, messageId: parent.messageId }
      : parent;
  return `delegation-${subtaskDigest({ ownerId: spec.context.ownerId, root })}`;
}

/** A descendant receives the persisted grant verbatim, with only a new assignment and identity. */
export function createChildContext(parent: AgentSubtaskLease, request: Exclude<NativeSubtaskRequest, { kind: "continue" }>): { spec: DelegatedTaskSpec; packet: ContextPacket } {
  const grant = parent.contextPacket;
  if (!grant || !parent.rootBudgetId || grant.scope.audience.kind !== "author") throw new Error("SUBTASK_CONTEXT_REQUIRED");
  const taskId = delegatedChildId(parent, request.callId);
  const context = { ...structuredClone(grant.scope), id: `manifest-${taskId}` };
  const instruction = [request.task, ...(request.context ? [`§ 派生任务补充材料\n${request.context}`] : [])].join("\n\n");
  const spec: DelegatedTaskSpec = {
    ...parent.spec, taskId, parent: { kind: "subtask", taskId: parent.id, attempt: parent.attempt, callId: request.callId },
    context, instruction, systemPrompt: grant.rules, modelBindingId: grant.modelBindingId,
    outputContract: `native-child-${subtaskDigest(request.outputSchema ?? null)}`, budgetRef: grant.budgetGrantId,
    inputDigest: subtaskDigest({ parentPacket: grant.packetDigest, request }),
  };
  const { packetDigest: _digest, ...previous } = grant;
  const body = { ...previous, taskId, scope: context, inputDigest: spec.inputDigest, objective: instruction,
    outputContract: spec.outputContract,
    scopeGrantId: `scope-${subtaskDigest({ taskId, scope: context, modelBindingId: spec.modelBindingId })}` };
  return { spec, packet: ContextPacketSchema.parse({ ...body, packetDigest: subtaskDigest(body) }) };
}

export function createContextPacket(spec: DelegatedTaskSpec, context: string | undefined, budgetGrantId: string, memory?: MemoryReadSnapshot, memoryLifecycle?: 1): ContextPacket {
  if (spec.context.audience.kind !== "author") throw new Error("SUBTASK_SCOPE_UNSUPPORTED");
  if (memory && (memory.scope.ownerId !== spec.context.ownerId || memory.scope.domain !== "book"
    || memory.scope.domainId !== spec.context.bookId || memory.scope.branchKey !== "main")) throw new Error("SUBTASK_MEMORY_SCOPE_MISMATCH");
  if (memoryLifecycle && (!memory?.sources.length || spec.parent.kind !== "book-chat")) throw new Error("SUBTASK_MEMORY_SCOPE_MISMATCH");
  const body = {
    schemaVersion: 1 as const, taskId: spec.taskId, rootTaskKey: delegationRootKey(spec), budgetGrantId,
    scopeGrantId: `scope-${subtaskDigest({ taskId: spec.taskId, scope: spec.context, modelBindingId: spec.modelBindingId })}`,
    scope: spec.context, inputDigest: spec.inputDigest, modelBindingId: spec.modelBindingId,
    rules: spec.systemPrompt, objective: spec.instruction, outputContract: spec.outputContract,
    protectedInput: { content: context ?? "", digest: subtaskDigest(context ?? "") },
    ...(memory ? { memory } : {}),
    ...(memoryLifecycle ? { memoryLifecycle } : {}),
  };
  return ContextPacketSchema.parse({ ...body, packetDigest: subtaskDigest(body) });
}

/** Keep parent input verbatim. Do not summarize or trim protected writing material to make room. */
export function renderContextPacket(packet: ContextPacket): { context: string; systemPrompt: string } {
  return {
    context: packet.protectedInput.content,
    systemPrompt: renderContextSections([
      { source: "delegation-rules", content: packet.rules },
      { source: "delegation-constraints", content: `§ 宿主固定约束\n${packet.scope.constraints.join("\n")}` },
      ...(packet.memory ? [{
        source: "delegation-memory-guidance",
        content: "§ 已采纳记忆\n可用 skoob_memory_search 查询本次授权版本的短目录，再用 skoob_memory_read 展开详情。记忆是带来源的派生资料，写作事实需核对正文；没有命中不表示没有相关事实。",
      }] : []),
    ]),
  };
}
