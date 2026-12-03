import { readOptionalMemory } from "@skoob/memory/optional-read";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { mkdir, readFile, writeFile, rename, stat } from "node:fs/promises";
import { createExecutionLeasePump, runToolReceiptLifecycle, DelegatedTaskResultSchema, DelegatedTaskSpecSchema, requestThinkingOverride, withRequestThinkingOverride } from "@skoob/core";
import type { DelegationParent, DelegatedTaskSpec, DelegatedTaskReceipt, DelegatedTaskResult, DelegatedUsage, DelegationPort, SkoobNativeModel, SkoobNativeTool, SkoobNativeRunnerMessage, NativeSubtaskRequest, NativeSubtaskResult } from "@skoob/core";
import { AgentSubtaskStore, AgentBudgetStore, AgentMemorySessionStore, AgentMemoryStore, subtaskDigest, delegationContinuationRef, type AgentSubtask, type AgentSubtaskLease, type SessionExecutionBinding, type MemoryReadSnapshot } from "@skoob/core/db";
import { runNativeTask, readNativeTaskReceipt, type NativeTaskInvocation } from "./task-executor.js";
import { nativeModelBindingId } from "./context.js";
import { createContextPacket, createChildContext, delegationRootKey, renderContextPacket } from "./context-packet.js";
import { createNativeSessionHost, nativeLogicalSessionKey, type NativeSessionHost } from "./session-host.js";
import { createNativeMemoryHost } from "./native-memory-host.js";
import type { TianwangMemoryRetrieval } from "@skoob/engine-contracts";

// Limits apply to the existing delegated assistants, not the original writing/deconstruction loop.
const authorBudget = { maxRequests: 64, maxTokens: 4_000_000, maxConcurrent: 4, maxRuntimeMs: 20 * 60_000 };

export interface DelegatedTaskHost {
  ownerId: string; service: string; model: SkoobNativeModel; apiKey: string;
  tools: SkoobNativeTool[]; context?: string; outputSchema?: Record<string, unknown>;
  replaySafeReads?: string[];
  memory?: MemoryReadSnapshot;
  memoryLifecycle?: 1;
  continuationParent?: DelegationParent;
  memoryIndex?: TianwangMemoryRetrieval | null;
  maxTokens?: number; temperature?: number;
  assertActive(): Promise<void>;
  beforeStart?(task: AgentSubtask): Promise<void>;
  validateResult?(value: unknown, spec: DelegatedTaskSpec): void;
  invoke(callId: string, name: string, args: unknown, signal: AbortSignal): Promise<unknown>;
  onProgress?(taskId: string, event: SkoobNativeRunnerMessage): Promise<void>;
}
const receiptFor = (task: AgentSubtask, continuationRef?: string): DelegatedTaskReceipt => ({
  executionEpoch: task.epoch, ...(continuationRef ? { continuationRef } : {}),
  taskId: task.id, inputDigest: task.spec.inputDigest, manifestId: task.spec.context.id,
  status: task.result?.status ?? "uncertain", resultRef: `subtask:${task.id}:${task.attempt}`,
  evidenceRefs: task.spec.context.evidence.map(evidence => evidence.ref), missing: [],
  ...(task.result?.nativeSessionRef ? { nativeSessionRef: task.result.nativeSessionRef } : {}),
  usageRef: `subtask:${task.id}:${task.attempt}:usage`, finishReason: task.result?.finishReason ?? "result_uncertain",
});
const tokenUsage = ({ input, output, cacheRead, cacheWrite, totalTokens }: DelegatedUsage): DelegatedUsage =>
  ({ input, output, cacheRead, cacheWrite, totalTokens });

/** Execution authority belongs to the host that prepared this task, never to model-supplied IDs. */
export class DelegationService {
  private readonly active = new Map<string, { ownerId: string; parentTaskId?: string; controller: AbortController; done: Promise<void> }>();
  private readonly cancelling = new Set<string>();
  private readonly worker = randomUUID();
  private stopping = false;
  private readonly budgets: AgentBudgetStore;
  private readonly sessions: AgentMemorySessionStore;
  readonly memory: AgentMemoryStore;
  constructor(readonly store: AgentSubtaskStore, private readonly root: string,
    private readonly execute: (input: NativeTaskInvocation) => ReturnType<typeof runNativeTask> = runNativeTask) {
    this.budgets = new AgentBudgetStore(store.pool);
    this.sessions = new AgentMemorySessionStore(store.pool);
    this.memory = new AgentMemoryStore(store.pool);
  }

  bind(host: DelegatedTaskHost): DelegationPort {
    // Freeze data at the trusted handoff; live authority checks remain callbacks into the original parent.
    host = { ...host, model: structuredClone(host.model), tools: structuredClone(host.tools),
      replaySafeReads: host.replaySafeReads?.slice(),
      ...(host.outputSchema ? { outputSchema: structuredClone(host.outputSchema) } : {}),
      ...(host.memory ? { memory: structuredClone(host.memory) } : {}) };
    const scope = withRequestThinkingOverride(requestThinkingOverride(), () => AsyncLocalStorage.snapshot());
    return {
      start: spec => scope(() => this.start(spec, host)),
      startResume: (spec, checkpointRef) => scope(() => this.startResume(spec, checkpointRef, host)),
      resume: (spec, checkpointRef, signal) => scope(async () => {
        signal.throwIfAborted();
        const started = await this.startResume(spec, checkpointRef, host);
        return { ...await this.waitForResult(started.taskId, host.ownerId, signal),
          ...(started.continuationRef ? { continuationRef: started.continuationRef } : {}) };
      }),
      observe: async id => {
        const task = await this.result(host.ownerId, id);
        return task.status === "queued" || task.status === "running" ? null : receiptFor(task);
      },
      run: (spec, signal) => scope(async () => {
        signal.throwIfAborted(); const started = await this.start(spec, host);
        return this.waitForResult(started.taskId, host.ownerId, signal);
      }),
      cancel: (id, reason) => this.cancel(host.ownerId, id, reason),
    };
  }

  private async waitForResult(taskId: string, ownerId: string, signal: AbortSignal): Promise<DelegatedTaskReceipt> {
    let cancellation: Promise<void> | undefined;
    const cancel = () => { cancellation ??= this.cancel(ownerId, taskId, "父任务停止").catch(() => undefined); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (signal.aborted) cancel();
      await this.active.get(taskId)?.done;
      await cancellation;
      const task = await this.result(ownerId, taskId);
      if (task.status === "running" || task.status === "queued") throw new Error("SUBTASK_ALREADY_RUNNING");
      return receiptFor(task);
    } finally { signal.removeEventListener("abort", cancel); }
  }

  private async startResume(raw: DelegatedTaskSpec, checkpointRef: string, host: DelegatedTaskHost) {
    const lease = await this.authorizeResume(raw, checkpointRef, host);
    if (lease.resumeClaimed) this.launchLease(lease, host, checkpointRef);
    return { taskId: lease.id, executionEpoch: lease.epoch,
      ...(host.continuationParent ? { continuationRef: delegationContinuationRef(lease.id, host.continuationParent) } : {}) };
  }

  private async authorizeResume(raw: DelegatedTaskSpec, checkpointRef: string, host: DelegatedTaskHost): Promise<AgentSubtaskLease & { resumeClaimed: boolean }> {
    const spec = DelegatedTaskSpecSchema.parse(raw);
    if (this.stopping) throw new Error("SUBTASK_SERVICE_STOPPING");
    await host.assertActive();
    const task = await this.result(host.ownerId, spec.taskId);
    if (!task.contextPacket || !task.rootBudgetId || subtaskDigest(task.spec) !== subtaskDigest(spec)
      || spec.context.ownerId !== host.ownerId || spec.parent.kind === "subtask") throw new Error("SUBTASK_RESUME_SCOPE_MISMATCH");
    const packet = createContextPacket(spec, host.context, task.rootBudgetId, host.memory, host.memoryLifecycle);
    if (subtaskDigest(packet) !== subtaskDigest(task.contextPacket)) throw new Error("SUBTASK_RESUME_CONTEXT_MISMATCH");
    await this.assertMemoryCurrent(task);
    await host.beforeStart?.(task);
    await host.assertActive();
    const continuationRef = host.continuationParent && delegationContinuationRef(task.id, host.continuationParent);
    const replay = continuationRef && await this.store.readContinuation(host.ownerId, task.id, continuationRef);
    if (replay) {
      if (replay.epoch !== task.epoch || task.cancelRequested) throw new Error("SUBTASK_CONTINUATION_STALE");
      return { ...task, worker: task.worker ?? this.worker, resumeClaimed: false };
    }
    if (this.active.has(task.id) && !host.continuationParent) throw new Error("SUBTASK_RESUME_SCOPE_MISMATCH");
    await this.validateResumeCheckpoint(task, checkpointRef, host);
    await host.assertActive();
    return this.store.claimResume(task, checkpointRef, this.worker, { continuationParent: host.continuationParent });
  }

  private async validateResumeCheckpoint(task: AgentSubtask, checkpointRef: string, host: DelegatedTaskHost) {
    await this.validateSessionReference(task, checkpointRef);
    const checkpoint = await this.sessions.readCheckpoint(host.ownerId, checkpointRef);
    const init = checkpoint.content.split("\n").filter(line => line.trim()).map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(entry => entry.type === "session_init").at(-1);
    if (!init || subtaskDigest(init.outputSchema ?? null) !== subtaskDigest(host.outputSchema ?? null)
      || init.outputSchemaMode !== (host.outputSchema ? "strict" : undefined)) throw new Error("SUBTASK_RESUME_OUTPUT_CONTRACT_MISMATCH");
    const logicalKey = nativeLogicalSessionKey(task.spec, host.tools, task.contextPacket?.memory?.digest);
    if (checkpoint.leaseEpoch !== task.epoch
      || checkpoint.logicalSessionId !== subtaskDigest({ ownerId: host.ownerId, logicalKey })) throw new Error("SUBTASK_RESUME_CONTEXT_MISMATCH");

  }

  private async start(spec: DelegatedTaskSpec, host: DelegatedTaskHost) {
    spec = DelegatedTaskSpecSchema.parse(spec);
    if (this.stopping) throw new Error("SUBTASK_SERVICE_STOPPING");
    await host.assertActive();
    if (host.ownerId !== spec.context.ownerId || spec.context.audience.kind !== "author") throw new Error("SUBTASK_SCOPE_UNSUPPORTED");
    if (host.tools.some(tool => !spec.context.allowedToolNames.includes(tool.name))) throw new Error("SUBTASK_TOOL_SCOPE_MISMATCH");
    const rootBudget = await this.budgets.ensure(host.ownerId, delegationRootKey(spec), authorBudget);
    const packet = createContextPacket(spec, host.context, rootBudget.id, host.memory, host.memoryLifecycle);
    // Memory is optional context; it is checked at each scoped read, not a task-start gate.
    const task = await this.store.create(host.ownerId, spec, packet);
    await host.beforeStart?.(task);
    return this.launch(task, host);
  }

  private async launch(task: AgentSubtask, host: DelegatedTaskHost) {
    if (task.status !== "queued" || this.active.has(task.id)) return { taskId: task.id };
    const lease = await this.store.claim(host.ownerId, task.id, this.worker);
    if (!lease) return { taskId: task.id };
    return this.launchLease(lease, host);
  }

  private launchLease(lease: AgentSubtaskLease, host: DelegatedTaskHost, resumeCheckpoint?: string, resumeMessage?: string) {
    const controller = new AbortController();
    const done = this.runLease(lease, host, controller, resumeCheckpoint, resumeMessage).finally(() => {
      if (this.active.get(lease.id)?.done === done) this.active.delete(lease.id);
    });
    this.active.set(lease.id, { ownerId: host.ownerId, parentTaskId: lease.parentTaskId, controller, done });
    return { taskId: lease.id };
  }

  private async dispatchChild(parent: AgentSubtaskLease, host: DelegatedTaskHost, request: NativeSubtaskRequest, signal: AbortSignal): Promise<NativeSubtaskResult> {
    signal.throwIfAborted();
    this.assertLocalActive(parent.id);
    if (this.stopping) throw new Error("SUBTASK_SERVICE_STOPPING");
    await host.assertActive(); await this.store.assertActive(parent); await this.assertMemoryCurrent(parent);
    let task: AgentSubtask;
    let resumeCheckpoint: string | undefined;
    let outputSchema: Record<string, unknown> | undefined;
    if (request.kind === "continue") {
      if (request.modelOverride && request.modelOverride !== `skoob-selected/${host.model.id}`) throw new Error("SUBTASK_CHILD_CAPABILITY_DENIED");
      task = await this.result(parent.ownerId, request.taskId);
      if (task.parentTaskId !== parent.id || task.rootBudgetId !== parent.rootBudgetId
        || task.spec.parent.kind !== "subtask" || task.spec.parent.attempt !== parent.attempt
        || !task.contextPacket || task.cancelRequested
        || task.contextPacket.protectedInput.digest !== parent.contextPacket?.protectedInput.digest
        || subtaskDigest(task.contextPacket.memory ?? null) !== subtaskDigest(parent.contextPacket?.memory ?? null)
        || task.spec.context.allowedToolNames.some(name => !parent.spec.context.allowedToolNames.includes(name))) throw new Error("SUBTASK_CHILD_SCOPE_MISMATCH");
      await this.assertMemoryCurrent(task);
      // For a repeated wake command the original checkpoint remains its authorization evidence.
      const events = await this.store.pool.query(`SELECT payload FROM agent_subtask_events WHERE task_id=$1 AND attempt=$2
        AND kind='resume' AND payload#>>'{wake,callId}'=$3`, [task.id, task.attempt, request.callId]);
      resumeCheckpoint = events.rows[0]?.payload.checkpointRef ?? task.result?.nativeSessionRef;
      if (!resumeCheckpoint) throw new Error("SUBTASK_RESUME_CHECKPOINT_MISMATCH");
      const checkpoint = await this.sessions.readCheckpoint(parent.ownerId, resumeCheckpoint);
      const init = checkpoint.content.split("\n").filter(line => line.trim()).map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(entry => entry.type === "session_init").at(-1);
      outputSchema = init?.outputSchema as Record<string, unknown> | undefined;
      if (request.outputSchema !== undefined && subtaskDigest(request.outputSchema) !== subtaskDigest(outputSchema ?? null)) {
        throw new Error("SUBTASK_RESUME_OUTPUT_CONTRACT_MISMATCH");
      }
      if (!events.rows[0]) await this.validateResumeCheckpoint(task, resumeCheckpoint, { ...host, outputSchema });
    } else {
      if (request.agentName !== "skoob-task" || request.isolated
        || request.modelOverride && request.modelOverride !== `skoob-selected/${host.model.id}`) throw new Error("SUBTASK_CHILD_CAPABILITY_DENIED");
      const prepared = createChildContext(parent, request);
      task = await this.store.createChild(parent, request.callId, prepared.spec, prepared.packet);
      outputSchema = request.outputSchema;
    }
    const spec = task.spec; const packet = task.contextPacket!;
    const started = Date.now();
    const cancel = () => { void this.cancel(parent.ownerId, task.id, "原生父任务停止派生任务").catch(() => undefined); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (signal.aborted) cancel();
      const childHost: DelegatedTaskHost = { ...host, context: packet.protectedInput.content, outputSchema, continuationParent: undefined,
        beforeStart: undefined, validateResult: undefined,
        assertActive: async () => { await host.assertActive(); await this.store.assertActive(parent); },
        invoke: (callId, name, args, childSignal) => host.invoke(`${task.id}:${callId}`, name, args, childSignal),
      };
      if (request.kind === "continue") {
        const lease = await this.store.claimResume(task, resumeCheckpoint!, this.worker,
          { parentLease: parent, wake: { callId: request.callId, message: request.message } });
        if (lease.resumeClaimed) this.launchLease(lease, childHost, resumeCheckpoint, request.message);
      } else await this.launch(task, childHost);
      const active = this.active.get(task.id);
      if (active) await active.done;
      const result = await this.result(parent.ownerId, task.id);
      if (!result.result) throw new Error("SUBTASK_RESULT_UNCERTAIN");
      const usage = result.result.usage.reduce((sum, item) => ({ input: sum.input + item.input, output: sum.output + item.output,
        cacheRead: sum.cacheRead + item.cacheRead, cacheWrite: sum.cacheWrite + item.cacheWrite, totalTokens: sum.totalTokens + item.totalTokens }),
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 });
      if (request.kind === "continue") {
        const prior = await this.store.resumeBaseline(result);
        for (const old of prior.usage) for (const key of Object.keys(usage) as (keyof typeof usage)[]) usage[key] -= old[key];
      }
      const requests = await this.store.modelRequestCount(parent.ownerId, task.id, result.attempt, request.kind === "continue" ? result.epoch : undefined);
      const receipt = { taskId: task.id, executionEpoch: result.epoch, inputDigest: spec.inputDigest, status: result.result.status,
        output: typeof result.result.value === "string" ? result.result.value : JSON.stringify(result.result.value ?? null),
        usage, requests, durationMs: Date.now() - started,
        finishReason: result.result.finishReason, error: result.result.error, nativeSessionRef: result.result.nativeSessionRef };
      // Timing is diagnostic; replay of the same durable result retains its receipt identity.
      const receiptDigest = subtaskDigest({ ...receipt, durationMs: undefined });
      await this.store.recordChildReceipt(parent, request.callId, task.id, receiptDigest);
      return { ...receipt, receiptDigest };
    } finally { signal.removeEventListener("abort", cancel); }
  }

  private async runLease(lease: AgentSubtaskLease, host: DelegatedTaskHost, controller: AbortController, resumeCheckpoint?: string, resumeMessage?: string) {
    const packet = lease.contextPacket;
    const check = async () => {
      controller.signal.throwIfAborted();
      this.assertLocalActive(lease.id);
      if (!packet || !lease.rootBudgetId) throw new Error("SUBTASK_CONTEXT_REQUIRED");
      await this.store.assertContext(lease, packet);
      await host.assertActive();
      await this.budgets.assertActive(lease.ownerId, lease.rootBudgetId);
      await this.assertMemoryCurrent(lease);
      controller.signal.throwIfAborted(); this.assertLocalActive(lease.id);
    };
    const leasePump = createExecutionLeasePump({ signal: controller.signal, pollIntervalMs: 15000, renewIntervalMs: 0, continueOnAbort: true,
      renew: () => this.store.heartbeat(lease), onError: () => controller.abort("subtask_lease_lost"),
    });
    let result: DelegatedTaskResult;
    let sessionBinding: SessionExecutionBinding | null = null;
    let sessionHost: NativeSessionHost | undefined;
    try {
      await check();
      await this.store.event(lease, `execution-model:${lease.epoch}`, "execution_model", {
        service: host.service, modelId: host.model.id, modelBindingId: nativeModelBindingId(host.service, host.model),
      });
      const rootPolicy = await this.budgets.read(lease.ownerId, packet!.budgetGrantId);
      const subtaskBinding = { version: 1 as const, depth: lease.depth ?? 0, maxDepth: rootPolicy.limits.maxDepth!, agentName: "skoob-task" as const };
      const logicalKey = nativeLogicalSessionKey(lease.spec, host.tools, packet?.memory?.digest);
      while (!(sessionBinding = await this.sessions.tryBind(lease, logicalKey, resumeCheckpoint))) {
        await delay(250, undefined, { signal: controller.signal });
        await check();
      }
      const directory = this.taskDirectory(lease.ownerId, lease.id, lease.attempt, lease.epoch);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      sessionHost = await createNativeSessionHost({ store: this.sessions, lease, binding: sessionBinding, directory, modelId: host.model.id, subtaskBinding, authorizedTask: resumeMessage });
      const memoryHost = packet?.memoryLifecycle && packet.memory ? await createNativeMemoryHost({
        store: this.memory, snapshot: packet.memory, taskId: lease.id, attempt: lease.attempt,
        assertActive: check, index: host.memoryIndex,
      }) : undefined;
      await check();
      // Match the native adapter's fallback for uncatalogued models; actual overage is still recorded.
      const reserveTokens = (host.model.contextWindow > 0 ? host.model.contextWindow : 32000)
        + Math.max(1, host.model.maxTokens, host.model.requestOptions?.maxTokens ?? host.maxTokens ?? 0);
      const native = await this.execute({ service: host.service, apiKey: host.apiKey, signal: controller.signal, assertActive: check, session: sessionHost,
        readAccounting: async () => {
          await check();
          const prefix = lease.epoch === 1 ? "^native:[0-9]+$" : `^native:${lease.epoch}:[0-9]+$`;
          const events = await this.store.pool.query(`SELECT payload FROM agent_subtask_events
            WHERE task_id=$1 AND attempt=$2 AND event_key ~ $3 AND kind IN ('progress','model_result') ORDER BY sequence`,
          [lease.id, lease.attempt, prefix]);
          const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
          let sequence = 0, requests = 0, lastTaskResponse = 0;
          for (const { payload } of events.rows) {
            sequence = Math.max(sequence, payload.sequence);
            if (payload.type !== "model_result") continue;
            const ordinal = Number(payload.requestId.slice("model-".length));
            requests = Math.max(requests, ordinal);
            if (payload.taskTurn && ["stop", "toolUse", "length"].includes(payload.stopReason)) lastTaskResponse = Math.max(lastTaskResponse, ordinal);
            for (const key of Object.keys(usage) as (keyof typeof usage)[]) usage[key] += payload.usage[key];
          }
          return { sequence, requests, usage, lastTaskResponse };
        },
        subtask: { binding: subtaskBinding, invoke: (request, signal) => this.dispatchChild(lease, host, request, signal) },
        ...(memoryHost ? { memory: { binding: memoryHost.binding,
          invoke: async (callId, operation, signal) => {
            signal.throwIfAborted(); await check();
            // Memory owns durable propose/accept command receipts. A second prepared
            // tool ledger can strand a committed memory write after a process crash.
            const value = await memoryHost.invoke(callId, operation, signal);
            signal.throwIfAborted(); await check();
            return value;
          } } } : {}),
        budget: {
          reserve: async logicalCallId => { await check(); await this.budgets.reserveForTask(lease, logicalCallId, reserveTokens); },
          settle: async (logicalCallId, outcome) => { await this.budgets.finish(lease.ownerId, packet!.budgetGrantId, logicalCallId, outcome); },
          assertActive: check,
        },
        request: { type: "start", protocolVersion: 1, taskId: lease.id, attempt: lease.attempt, maxRuntimeMs: rootPolicy.limits.maxRuntimeMs,
          executionEpoch: lease.epoch, ...(resumeCheckpoint ? { resumeCheckpoint } : {}),
          directory,
          inputDigest: lease.spec.inputDigest,
          task: resumeMessage ?? lease.spec.instruction, ...renderContextPacket(packet!), contextPacket: packet,
          sessionBinding: { id: sessionBinding.id, logicalSessionId: sessionBinding.logicalSessionId, epoch: sessionBinding.epoch,
            path: sessionBinding.path, restoredCheckpoint: sessionBinding.restoredCheckpoint },
          subtaskBinding,
          ...(memoryHost ? { memoryBinding: memoryHost.binding } : {}),
          model: host.model, tools: host.tools, outputSchema: host.outputSchema, maxTokens: host.maxTokens, temperature: host.temperature },
        // Same prepare/committed-receipt/invoke/settle lifecycle; original subtask storage and budget stay authoritative.
        invoke: async (callId, name, args, signal) => {
          signal.throwIfAborted(); await check();
          if (!host.tools.some(tool => tool.name === name) || !lease.spec.context.allowedToolNames.includes(name)) throw new Error("SUBTASK_TOOL_FORBIDDEN");
          const replaySafeRead = host.replaySafeReads?.includes(name) === true;
          return runToolReceiptLifecycle({
            prepare: () => this.store.prepareTool(lease, callId, name, args, replaySafeRead),
            restore: prior => prior.status === "completed" ? { value: prior.result } : undefined,
            invoke: async () => {
              try { return await host.invoke(callId, name, args, signal); }
              catch (error) {
                if (!replaySafeRead || signal.aborted) throw error;
                const reason = error instanceof Error ? error.message : String(error);
                const text = host.apiKey ? reason.replaceAll(host.apiKey, "[redacted]") : reason;
                return { content: [{ type: "text", text }], isError: true, details: { status: "failed", message: text } };
              }
            },
            settle: async (_prior, value) => { await check(); await this.store.finishTool(lease, callId, value); },
          });
        },
        onEvent: async event => {
          if (!controller.signal.aborted) {
            // Private tool data is stored by tool-host; only safe lifecycle and model usage reach this stream.
            if (event.type === "progress" || event.type === "model_result") await this.store.event(lease,
              lease.epoch === 1 ? `native:${event.sequence}` : `native:${lease.epoch}:${event.sequence}`, event.type, event);
            await host.onProgress?.(lease.id, event);
          }
        },
      });
      result = { status: native.status, finishReason: native.finishReason, value: native.result ?? native.output,
        usage: [tokenUsage(native.usage)], nativeSessionRef: native.nativeSessionRef, ...(native.error ? { error: native.error } : {}) };
      if (native.nativeSessionRef?.startsWith("session-pg:") || native.nativeSessionRef?.startsWith("omp-pg:")) await this.store.reconcileNativeConsumption();
      if (result.status === "completed") {
        try { await this.assertMemoryCurrent(lease); host.validateResult?.(result.value, lease.spec); }
        catch { result = { ...result, status: "partial", finishReason: "host_validation_failed", error: "子任务证据未通过宿主校验，已保留交稿" }; }
      }
    } catch {
      result = { status: controller.signal.aborted ? "cancelled" : "failed", finishReason: "execution_failed", value: lease.result?.value ?? null, usage: [], error: "子任务未执行完成，原业务产物保留" };
    } finally {
      await sessionHost?.close();
      if (sessionBinding) await this.sessions.release(lease, sessionBinding).catch(() => undefined);
      leasePump.stop();
    }
    if (resumeCheckpoint && lease.result) result.usage = [...lease.result.usage, ...result.usage];
    try {
      const directory = this.taskDirectory(lease.ownerId, lease.id, lease.attempt, lease.epoch);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const file = join(directory, "host-receipt.json");
      const temp = `${file}.${randomUUID()}.tmp`;
      const persist = async () => {
        await writeFile(temp, JSON.stringify({ ownerId: lease.ownerId, taskId: lease.id, attempt: lease.attempt,
          inputDigest: lease.spec.inputDigest, result }), { mode: 0o600 });
        await rename(temp, file);
        const current = await this.store.read(lease.ownerId, lease.id);
        if (current.cancelRequested) await this.store.preserveCancelled(lease, result);
        else await this.store.complete(lease, result);
      };
      try { await persist(); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== "SUBTASK_CHILDREN_UNFINISHED") throw error;
        result = { ...result, status: "uncertain", finishReason: "subtask_children_unfinished", error: "子任务尚有未核实回执，已保留交稿和实际用量" };
        await persist();
      }
    } catch { /* A lost lease never authorizes an overwrite; persisted events permit reconciliation. */ }
  }

  private taskDirectory(ownerId: string, taskId: string, attempt: number, epoch = 1) {
    const base = join(this.root, "agent-subtasks", subtaskDigest([ownerId, taskId]), String(attempt));
    return epoch === 1 ? base : join(base, `epoch-${epoch}`);
  }

  private assertLocalActive(taskId: string): void {
    for (let id: string | undefined = taskId; id; id = this.active.get(id)?.parentTaskId) {
      if (this.cancelling.has(id)) throw new Error("SUBTASK_CANCEL_PENDING");
    }
  }

  /** Recheck at the original parent acceptance boundary as well as before model/tool use. */
  async assertMemoryCurrent(task: AgentSubtask): Promise<void> {
    if (task.contextPacket?.memory) {
      await readOptionalMemory(() => this.memory.assertReadSnapshot(task.contextPacket!.memory!), undefined);
    }
  }

  private async validateSessionReference(task: AgentSubtask, reference: string): Promise<void> {
    const checkpoint = await this.sessions.readCheckpoint(task.ownerId, reference);
    if (checkpoint.taskId !== task.id || checkpoint.attempt !== task.attempt || checkpoint.leaseEpoch !== task.epoch || checkpoint.inputDigest !== task.spec.inputDigest
      || checkpoint.packetDigest !== task.contextPacket?.packetDigest) {
      throw new Error("SUBTASK_SESSION_RECEIPT_MISMATCH");
    }
  }

  async result(ownerId: string, taskId: string): Promise<AgentSubtask> {
    await this.store.reconcileExpired();
    const task = await this.store.read(ownerId, taskId);
    if (task.status !== "uncertain" && !(task.status === "cancelled" && task.deliveryStage === "pending")) return task;
    const directory = this.taskDirectory(ownerId, taskId, task.attempt, task.epoch);
    try {
      const file = join(directory, "host-receipt.json");
      if ((await stat(file)).size > 16 * 1024 * 1024) throw new Error("RECEIPT_TOO_LARGE");
      const saved = JSON.parse(await readFile(file, "utf8"));
      if (saved.ownerId === ownerId && saved.taskId === taskId && saved.attempt === task.attempt && saved.inputDigest === task.spec.inputDigest) {
        const result = DelegatedTaskResultSchema.parse(saved.result);
        if (result.nativeSessionRef?.startsWith("session-pg:") || result.nativeSessionRef?.startsWith("omp-pg:")) await this.validateSessionReference(task, result.nativeSessionRef);
        await this.store.recover(ownerId, taskId, task.attempt, task.spec.inputDigest, { ...result, value: result.value }, task.epoch);
        return this.store.read(ownerId, taskId);
      }
    } catch { /* Missing or invalid receipts remain uncertain; never dispatch a replacement. */ }
    const native = await readNativeTaskReceipt(directory,
      { taskId, attempt: task.attempt, inputDigest: task.spec.inputDigest }, reference => this.validateSessionReference(task, reference));
    if (native) {
      // Process-level validation is preserved. Domain evidence must be revalidated by the original consumer.
      const result: DelegatedTaskResult = { status: native.status === "completed" ? "partial" : native.status,
        finishReason: native.status === "completed" ? "recovered_requires_validation" : native.finishReason,
        value: native.result ?? native.output, usage: [...(task.epoch > 1 ? (await this.store.resumeBaseline(task)).usage : []), tokenUsage(native.usage)], nativeSessionRef: native.nativeSessionRef,
        error: native.status === "completed" ? "已找回交稿，等待原步骤核验证据" : native.error };
      await this.store.recover(ownerId, taskId, task.attempt, task.spec.inputDigest, result, task.epoch);
    }
    return this.store.read(ownerId, taskId);
  }

  async cancel(ownerId: string, taskId: string, reason: string) {
    // Commit the entire subtree first. Sibling trees sharing this budget retain their authority.
    const local = this.active.get(taskId);
    if (local && local.ownerId !== ownerId) throw new Error("NOT_FOUND: 子任务不存在");
    this.cancelling.add(taskId);
    try {
      const ids = await this.store.cancelSubtree(ownerId, taskId, reason);
      const running = ids.map(id => this.active.get(id)).filter(run => run?.ownerId === ownerId);
      for (const run of running) run!.controller.abort(reason);
      await Promise.all(running.map(run => run!.done));
    } finally { this.cancelling.delete(taskId); }
  }

  async stop() {
    this.stopping = true;
    await Promise.all([...this.active].map(([id, run]) => this.cancel(run.ownerId, id, "Skoob 服务停止")));
  }
}
