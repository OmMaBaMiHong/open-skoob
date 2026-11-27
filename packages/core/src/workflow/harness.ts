import { withLlmCallScope } from "../llm/call-log.js";
import { createHash, randomUUID } from "node:crypto";
import { WorkflowVersionConflictError } from "./event-store-shared.js";
import type {
  ArtifactRef,
  PersistedWorkflowEvent,
  WorkflowEventInput,
  WorkflowPlan,
  WorkflowReview,
  WorkflowSnapshot,
  WorkflowStepContinuation,
  WorkflowStepExecutor,
  WorkflowStepPlan,
  WorkflowUsage,
  WorkflowArtifactWriter,
} from "./contracts.js";
import type { ArtifactStore } from "./artifact-store.js";
import type { PgWorkflowEventStore } from "./pg-event-store.js";
import { projectWorkflow, readWorkflowPlan } from "./projection.js";
import { normalizeWorkflowUsage } from "./usage.js";
import { createWorkflowLeaseHeartbeat } from "./lease-heartbeat.js";

export interface WorkflowHarnessOptions {
  readonly eventStore: PgWorkflowEventStore;
  readonly artifactStore: ArtifactStore;
  readonly executors: ReadonlyArray<WorkflowStepExecutor>;
  readonly ownerId?: string;
  readonly leaseMs?: number;
  readonly heartbeatMs?: number;
  readonly now?: () => Date;
  readonly readExecutionModel?: () => { readonly ownerId: string; readonly service: string; readonly model: string } | undefined;
}

/**
 * 单步执行的可选护栏参数。
 *
 * `signal` 由上层(如 HTTP 后台推进 / creation-loop advance)传入,触发时
 * 直接 abort 本步的内部 controller,让进行中的 LLM 调用立刻返回,
 * 而不是等 lease/duration 超时。不传时行为与旧签名完全一致。
 */
export interface WorkflowRunOptions {
  readonly signal?: AbortSignal;
  readonly onSnapshot?: (snapshot: WorkflowSnapshot) => void | Promise<void>;
}

export class WorkflowHarness {
  private readonly eventStore: PgWorkflowEventStore;
  private readonly artifactStore: ArtifactStore;
  private readonly executors = new Map<string, WorkflowStepExecutor>();
  private readonly active = new Map<string, AbortController>();
  private readonly advancing = new Set<string>();
  private readonly ownerId: string;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  private readonly now: () => Date;
  private readonly readExecutionModel: WorkflowHarnessOptions["readExecutionModel"];

  constructor(options: WorkflowHarnessOptions) {
    this.eventStore = options.eventStore;
    this.artifactStore = options.artifactStore;
    this.ownerId = options.ownerId ?? `worker-${randomUUID()}`;
    this.leaseMs = options.leaseMs ?? 300_000;
    this.heartbeatMs = options.heartbeatMs ?? Math.min(5_000, Math.max(1_000, Math.floor(this.leaseMs / 3)));
    this.now = options.now ?? (() => new Date());
    this.readExecutionModel = options.readExecutionModel;
    assertPositiveInteger(this.leaseMs, "workflow leaseMs");
    assertPositiveInteger(this.heartbeatMs, "workflow heartbeatMs");
    if (this.heartbeatMs >= this.leaseMs) {
      throw new Error("workflow heartbeatMs must be less than leaseMs.");
    }
    for (const executor of options.executors) {
      const key = executorKey(executor.type, executor.version);
      if (this.executors.has(key)) throw new Error(`Duplicate workflow executor ${key}.`);
      this.executors.set(key, executor);
    }
  }

  async start(plan: WorkflowPlan): Promise<WorkflowSnapshot> {
    validatePlan(plan, this.executors);
    await this.eventStore.append(plan.id, 0, [{
      type: "workflow.created",
      data: { plan: serializablePlan(plan) },
    }]);
    return await this.status(plan.id);
  }

  async status(workflowId: string): Promise<WorkflowSnapshot> {
    const snapshot = await this.eventStore.snapshot(workflowId);
    if (!snapshot) throw new Error(`Workflow ${workflowId} not found.`);
    return snapshot;
  }

  async runNext(workflowId: string, options?: WorkflowRunOptions): Promise<WorkflowSnapshot> {
    options?.signal?.throwIfAborted();
    // 同一实例重复进入不能重取后又释放原调用的租约。同步占位也覆盖 claim 的等待窗口。
    if (this.advancing.has(workflowId)) throw new WorkflowBusyError(`Workflow ${workflowId} already has an active step.`);
    this.advancing.add(workflowId);
    let claimed = false;
    try {
      const claimedAt = this.now().getTime();
      claimed = await this.eventStore.claim(workflowId, this.ownerId, this.leaseMs);
      if (!claimed) throw new WorkflowBusyError(`Workflow ${workflowId} is leased by another worker.`);
      return await this.runClaimed(workflowId, claimedAt, options);
    } finally {
      try { if (claimed) await this.eventStore.releaseLease(workflowId, this.ownerId); }
      finally { this.advancing.delete(workflowId); }
    }
  }

  private async runClaimed(workflowId: string, claimedAt: number, options?: WorkflowRunOptions): Promise<WorkflowSnapshot> {
    let events = await this.eventStore.read(workflowId);
    let snapshot = projectWorkflow(events);
    if (
      snapshot.status === "succeeded"
      || snapshot.status === "cancelled"
    ) return snapshot;
    if (snapshot.status === "paused" || snapshot.status === "awaiting_review") {
      throw new Error(`Workflow ${workflowId} is ${snapshot.status}; it cannot run the next step.`);
    }
    if (this.active.has(workflowId)) throw new WorkflowBusyError(`Workflow ${workflowId} already has an active step.`);

    const plan = readWorkflowPlan(events);
    const step = nextStep(plan.steps, snapshot);
    if (!step) {
      await this.append(workflowId, [{ type: "workflow.succeeded", data: {} }]);
      return await this.status(workflowId);
    }
    const executor = this.executor(step);
    const fingerprint = executor.fingerprint(step.input);
    if (!/^[a-f0-9]{64}$/i.test(fingerprint)) {
      throw new Error(`Executor ${step.type}@${step.version} returned a non-SHA-256 fingerprint.`);
    }

    const attempt = (snapshot.steps.find((candidate) => candidate.id === step.id)?.attempt ?? 0) + 1;
    const reusable = reusableOutput(events, step.id, fingerprint);
    if (reusable && await this.verifyArtifacts(workflowId, step.id, reusable.artifacts)) {
      await this.finishReusedStep(workflowId, plan, step);
      return await this.status(workflowId);
    }

    const starting: WorkflowEventInput[] = [];
    const executionModel = this.readExecutionModel?.();
    if (snapshot.status === "queued") starting.push({ type: "workflow.started", data: {} });
    starting.push({
      type: "step.started",
      data: {
        stepId: step.id,
        attempt,
        fingerprint,
        ...(executionModel ? { executionModel } : {}),
      },
    });
    await this.append(workflowId, starting);

    const controller = new AbortController();
    this.active.set(workflowId, controller);
    // 外层 signal 透传:调用方取消推进时立即中断本步(LLM 调用/重试退避),
    // 不必等 lease 心跳或 duration 定时器。不传 signal 时此段完全无副作用。
    const externalSignal = options?.signal;
    const onExternalAbort = (): void => {
      controller.abort(externalSignal?.reason ?? new Error(`Workflow ${workflowId} aborted by caller.`));
    };
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const heartbeat = createWorkflowLeaseHeartbeat({
      signal: controller.signal, leaseMs: this.leaseMs, heartbeatMs: this.heartbeatMs, claimedAt,
      now: () => this.now().getTime(),
      renew: () => this.eventStore.renewLease(workflowId, this.ownerId, this.leaseMs),
      onLost: cause => controller.abort(new Error(`Workflow ${workflowId} lost its execution lease.`, { cause })),
    });
    try {
      await options?.onSnapshot?.(await this.status(workflowId));
      // 调用日志标签：本步内所有模型调用自动归到该工作流/步骤。
      const result = await withLlmCallScope({ workflowId, step: step.type, stepId: step.id, attempt, ...bookScope(step.input) }, () => executor.execute({
        workflowId,
        stepId: step.id,
        attempt,
        signal: controller.signal,
        artifacts: retryArtifactWriter(this.artifactStore, attempt),
        requestId: `${workflowId}:${step.id}:${attempt}`,
        retryProviderRequest: false,
        assertActive: async () => {
          controller.signal.throwIfAborted();
          if (!await this.eventStore.holdsLease(workflowId, this.ownerId)) throw new Error(`Workflow ${workflowId} lost its execution lease.`);
          const current = await this.status(workflowId);
          const activeStep = current.steps.find((candidate) => candidate.id === step.id);
          if (current.status !== "running" || activeStep?.status !== "running" || activeStep.attempt !== attempt) {
            throw new Error(`Workflow ${workflowId} step ${step.id} attempt ${attempt} is no longer active.`);
          }
          controller.signal.throwIfAborted();
        },
        recordUsage: (usage) => this.recordUsage(workflowId, step.id, usage, controller),
      }, step.input));
      if (!await this.verifyArtifacts(workflowId, step.id, result.artifacts)) {
        throw new Error(`Workflow ${workflowId} step ${step.id} returned an invalid artifact digest.`);
      }
      if (!await this.eventStore.holdsLease(workflowId, this.ownerId)) {
        throw new Error(`Workflow ${workflowId} lost its execution lease.`);
      }
      const afterRun = await this.status(workflowId);
      if (afterRun.status === "cancelled" || afterRun.status === "paused") return afterRun;
      const continuation = result.continuation
        ? validateContinuation(plan, snapshot, step, result.continuation, this.executors) ?? undefined
        : undefined;
      const usage = normalizeWorkflowUsage(result.usage);
      await this.finishStep(workflowId, plan, step, result.artifacts, result.output, usage, continuation);
      return await this.status(workflowId);
    } catch (error) {
      const current = await this.status(workflowId);
      if (current.status === "cancelled" || current.status === "paused") {
        return current;
      }
      if (!await this.eventStore.holdsLease(workflowId, this.ownerId)) throw error;
      await this.append(workflowId, [{
        type: "step.failed",
        data: { stepId: step.id, attempt, fingerprint, error: errorMessage(error) },
      }]);
      throw error;
    } finally {
      heartbeat.stop();
      externalSignal?.removeEventListener("abort", onExternalAbort);
      if (this.active.get(workflowId) === controller) this.active.delete(workflowId);
    }
  }

  async pause(workflowId: string): Promise<WorkflowSnapshot> {
    const snapshot = await this.status(workflowId);
    if (snapshot.status === "succeeded" || snapshot.status === "cancelled") return snapshot;
    if (snapshot.status !== "paused") {
      await this.append(workflowId, [{ type: "workflow.paused", data: {} }]);
      this.active.get(workflowId)?.abort(new Error(`Workflow ${workflowId} paused.`));
    }
    return await this.status(workflowId);
  }

  async bindExecutionHost(workflowId: string): Promise<void> {
    if (!await this.eventStore.bindExecutionHost(workflowId)) throw new WorkflowBusyError(`Workflow ${workflowId} is leased by another worker.`);
  }

  async resume(workflowId: string, options?: { background?: boolean; source?: "user" | "automatic"; pendingEffectsStepId?: string }): Promise<WorkflowSnapshot> {
    const snapshot = await this.status(workflowId);
    if (snapshot.status !== "paused" && snapshot.status !== "failed") {
      throw new Error(`Workflow ${workflowId} is ${snapshot.status}; only paused or failed workflows can resume.`);
    }
    if (!options?.background) await this.bindExecutionHost(workflowId);
    const data = { source: options?.source ?? "automatic", ...(options?.pendingEffectsStepId ? { pendingEffectsStepId: options.pendingEffectsStepId } : {}) };
    await this.append(workflowId, [{ type: "workflow.resumed", data }], { currentHostOnly: options?.background });
    return await this.status(workflowId);
  }

  async cancel(workflowId: string): Promise<WorkflowSnapshot> {
    const snapshot = await this.status(workflowId);
    if (snapshot.status === "succeeded" || snapshot.status === "cancelled") return snapshot;
    await this.append(workflowId, [{ type: "workflow.cancelled", data: {} }]);
    this.active.get(workflowId)?.abort(new Error(`Workflow ${workflowId} cancelled.`));
    return await this.status(workflowId);
  }

  async review(
    workflowId: string,
    stepId: string,
    review: WorkflowReview,
  ): Promise<WorkflowSnapshot> {
    // 驳回只有一种实现：rejectStep（待确认、已确认、已打回、失败、作废的都能重做）。
    if (review.decision === "reject") return this.rejectStep(workflowId, stepId, review.feedback ?? "");
    const events = await this.eventStore.read(workflowId);
    const snapshot = projectWorkflow(events);
    if (snapshot.status !== "awaiting_review" || snapshot.currentStepId !== stepId) {
      throw new Error(`Workflow ${workflowId} step ${stepId} 不在待确认状态，不能确认。`);
    }
    const plan = readWorkflowPlan(events);
    const step = plan.steps.find((candidate) => candidate.id === stepId)!;
    await this.bindExecutionHost(workflowId);
    const inputs: WorkflowEventInput[] = [{ type: "step.confirmed", data: { stepId } }];
    if (isLastStep(plan, step)) inputs.push({ type: "workflow.succeeded", data: {} });
    await this.append(workflowId, inputs);
    return await this.status(workflowId);
  }

  async revise(workflowId: string, stepId: string, sourceDigest: string): Promise<WorkflowSnapshot> {
    if (!/^[a-f0-9]{64}$/i.test(sourceDigest)) {
      throw new Error("Workflow revision sourceDigest must be a SHA-256 digest.");
    }
    const events = await this.eventStore.read(workflowId);
    const snapshot = projectWorkflow(events);
    const plan = readWorkflowPlan(events);
    const index = plan.steps.findIndex((step) => step.id === stepId);
    if (index < 0) throw new Error(`Workflow ${workflowId} has no step ${stepId}.`);
    if (snapshot.steps[index]?.status !== "confirmed") {
      throw new Error(`Workflow ${workflowId} step ${stepId} must be confirmed before revision.`);
    }
    const staleSteps = plan.steps.slice(index + 1).filter((step) => {
      const status = snapshot.steps.find((candidate) => candidate.id === step.id)?.status;
      return status !== "cancelled";
    });
    const inputs: WorkflowEventInput[] = [{
      type: "step.revised",
      data: { stepId, sourceDigest },
    }];
    for (const step of staleSteps) inputs.push({ type: "step.stale", data: { stepId: step.id } });
    if (staleSteps.length > 0) inputs.push({ type: "workflow.paused", data: {} });
    await this.append(workflowId, inputs);
    return await this.status(workflowId);
  }

  /**
   * 重新生成任意已确认步骤(用户/Agent 在会话中触发):仅标 step.rejected(重跑该步;
   * projection 中 step.rejected 会把 workflow 置为 paused)。不标记下游步骤 stale——
   * 已确认的下游步骤(世界观/大纲…)保持原样,确认该步后 nextStep 会从
   * 「第一个非 confirmed 步骤」继续。
   * 驳回的唯一实现（review 的 reject 也委托到这里）:待确认、已确认、已打回、失败、作废的步骤都能重做。
   */
  async rejectStep(
    workflowId: string,
    stepId: string,
    feedback: string,
    options: { readonly staleDownstream?: boolean; readonly resumeAtVersion?: number; readonly restartFailedAtVersion?: number } = {},
  ): Promise<WorkflowSnapshot> {
    const events = await this.eventStore.read(workflowId);
    const snapshot = projectWorkflow(events);
    const restartFailed = options.restartFailedAtVersion !== undefined;
    if (restartFailed && (snapshot.version !== options.restartFailedAtVersion || snapshot.status !== "failed" || snapshot.currentStepId !== stepId)) return snapshot;
    if (options.resumeAtVersion !== undefined &&
        (snapshot.version !== options.resumeAtVersion || snapshot.status !== "awaiting_review")) return snapshot;
    const plan = readWorkflowPlan(events);
    const index = plan.steps.findIndex((step) => step.id === stepId);
    if (index < 0) throw new Error(`Workflow ${workflowId} has no step ${stepId}.`);
    const status = snapshot.steps[index]?.status;
    // 待确认的产出也能直接带意见重新生成（作者看完不满意就改，不用先确认再打回）。
    if (status !== "confirmed" && status !== "rejected" && status !== "failed" && status !== "stale" && status !== "awaiting_review") {
      const reason = status === "running" ? "这一步正在生成，请等它完成后再重新生成" : `当前状态（${status ?? "unknown"}）不能重新生成`;
      throw new Error(`Workflow ${workflowId} step ${stepId}：${reason}。`);
    }
    // step.rejected 在 projection 中已把 workflow 置为 paused(currentStepId=stepId),
    // 无需再追加 workflow.paused——否则「无 stepId 的 paused」会把刚标的 rejected
    // 覆盖成 paused,丢掉该步被打回的语义。与 review(reject) 保持一致(只落 step.rejected)。
    await this.bindExecutionHost(workflowId);
    // A retry creates a new generation without replacing the author's earlier instructions.
    const inputs: WorkflowEventInput[] = [{ type: "step.rejected", data: restartFailed ? { stepId } : { stepId, feedback } }];
    if (options.staleDownstream) {
      for (const step of plan.steps.slice(index + 1)) {
        const downstream = snapshot.steps.find((candidate) => candidate.id === step.id)?.status;
        if (downstream && downstream !== "pending" && downstream !== "cancelled" && downstream !== "stale") {
          inputs.push({ type: "step.stale", data: { stepId: step.id } });
        }
      }
    }
    const resumeVersion = options.restartFailedAtVersion ?? options.resumeAtVersion;
    if (resumeVersion === undefined) await this.append(workflowId, inputs);
    else {
      inputs.push({ type: "workflow.resumed", data: { source: restartFailed ? "user" : "automatic" } });
      try {
        await this.eventStore.append(workflowId, resumeVersion, inputs, { currentHostOnly: true });
      } catch (error) {
        if (!restartFailed || !(error instanceof WorkflowVersionConflictError)) throw error;
      }
    }
    return await this.status(workflowId);
  }

  private executor(step: WorkflowStepPlan): WorkflowStepExecutor {
    const executor = this.executors.get(executorKey(step.type, step.version));
    if (!executor) throw new Error(`No workflow executor registered for ${step.type}@${step.version}.`);
    return executor;
  }

  private async append(
    workflowId: string,
    events: ReadonlyArray<WorkflowEventInput>,
    options?: { currentHostOnly?: boolean },
  ): Promise<void> {
    await this.eventStore.append(workflowId, await this.eventStore.version(workflowId), events, options);
  }

  /**
   * 强制停闸：本来不需要审阅的步骤（全自动策略），在这里再问一次要不要停在闸门。
   * 多人共创的书（编剧室）要求每一步都过闸门，不能被某一位共创者的「全自动」绕过。
   * 进程级钩子：所有 harness 实例共用；回调出错按「不强制」处理，不拖垮推进。
   */
  private static reviewOverride: ((workflowId: string) => Promise<boolean>) | null = null;

  static setReviewOverride(fn: ((workflowId: string) => Promise<boolean>) | null): void {
    WorkflowHarness.reviewOverride = fn;
  }

  private async needsReview(workflowId: string, step: WorkflowStepPlan): Promise<boolean> {
    if (step.requiresReview) return true;
    const override = WorkflowHarness.reviewOverride;
    // 导入的已有步骤（接续 / 支线合并时把已写好的章节零 token 搬进新流程）不过闸：它们早就是正史。
    if (!override || step.id === "anchor" || step.input.restoredStep !== undefined) return false;
    return override(workflowId).catch(() => false);
  }

  private async finishStep(
    workflowId: string,
    plan: WorkflowPlan,
    step: WorkflowStepPlan,
    artifacts: ReadonlyArray<ArtifactRef>,
    output: Readonly<Record<string, unknown>>,
    usage: WorkflowUsage,
    continuation?: WorkflowStepContinuation,
  ): Promise<void> {
    const inputs: WorkflowEventInput[] = [
      outputWrittenEvent(step.id, artifacts, output, usage),
      ...(continuation ? [stepsInsertedEvent(continuation)] : []),
    ];
    if (await this.needsReview(workflowId, step)) {
      inputs.push({ type: "step.awaiting-review", data: { stepId: step.id } });
    } else {
      inputs.push({ type: "step.confirmed", data: { stepId: step.id } });
      if (isLastStep(plan, step)) inputs.push({ type: "workflow.succeeded", data: {} });
    }
    await this.append(workflowId, inputs);
  }

  private async finishReusedStep(workflowId: string, plan: WorkflowPlan, step: WorkflowStepPlan): Promise<void> {
    const inputs: WorkflowEventInput[] = [];
    if (await this.needsReview(workflowId, step)) {
      inputs.push({ type: "step.awaiting-review", data: { stepId: step.id } });
    } else {
      inputs.push({ type: "step.confirmed", data: { stepId: step.id } });
      if (isLastStep(plan, step)) inputs.push({ type: "workflow.succeeded", data: {} });
    }
    await this.append(workflowId, inputs);
  }

  private async recordUsage(
    workflowId: string,
    stepId: string,
    value: WorkflowUsage,
    controller: AbortController,
  ): Promise<void> {
    if (!await this.eventStore.holdsLease(workflowId, this.ownerId)) {
      throw new Error(`Workflow ${workflowId} lost its execution lease.`);
    }
    const usage = normalizeWorkflowUsage(value);
    await this.append(workflowId, [{
      type: "step.usage-recorded",
      data: { stepId, usage },
    }]);
  }

  private async verifyArtifacts(
    workflowId: string,
    stepId: string,
    artifacts: ReadonlyArray<ArtifactRef>,
  ): Promise<boolean> {
    const ids = new Set<string>();
    for (const artifact of artifacts) {
      if (artifact.workflowId !== workflowId || artifact.stepId !== stepId || ids.has(artifact.id)) {
        return false;
      }
      ids.add(artifact.id);
      if (!await this.artifactStore.verify(artifact)) return false;
    }
    return true;
  }
}


function validatePlan(plan: WorkflowPlan, executors: ReadonlyMap<string, WorkflowStepExecutor>): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(plan.id)) throw new Error("Invalid workflow id.");
  if (plan.steps.length === 0) throw new Error("Workflow plan requires at least one step.");
  const ids = new Set<string>();
  for (const step of plan.steps) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(step.id)) throw new Error(`Invalid step id ${step.id}.`);
    if (ids.has(step.id)) throw new Error(`Duplicate workflow step id ${step.id}.`);
    ids.add(step.id);
    if (!executors.has(executorKey(step.type, step.version))) {
      throw new Error(`No workflow executor registered for ${step.type}@${step.version}.`);
    }
  }
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
}

function serializablePlan(plan: WorkflowPlan): Readonly<Record<string, unknown>> {
  return {
    id: plan.id,
    mode: plan.mode,
    steps: plan.steps.map((step) => ({
      id: step.id,
      type: step.type,
      version: step.version,
      input: step.input,
      requiresReview: step.requiresReview,
    })),
  };
}

function serializableStep(step: WorkflowStepPlan): Readonly<Record<string, unknown>> {
  return {
    id: step.id,
    type: step.type,
    version: step.version,
    input: step.input,
    requiresReview: step.requiresReview,
  };
}

function outputWrittenEvent(
  stepId: string,
  artifacts: ReadonlyArray<ArtifactRef>,
  output: Readonly<Record<string, unknown>>,
  usage: WorkflowUsage,
): WorkflowEventInput {
  return { type: "step.output-written", data: { stepId, artifacts, output, usage } };
}

function stepsInsertedEvent(continuation: WorkflowStepContinuation): WorkflowEventInput {
  return {
    type: "workflow.steps-inserted",
    data: {
      beforeStepId: continuation.beforeStepId,
      steps: continuation.steps.map(serializableStep),
    },
  };
}

/**
 * 校验 continuation,并返回**真正要插入**的那部分;全都已在计划里则返回 null。
 *
 * 重跑一个步骤(驳回重铸 / 从失败处重试)时,执行器会照常再提一次「下一步」——
 * 而上一次成功执行早就把它插进计划了。以前这里一律抛
 * 「Duplicate workflow continuation step id chapter_write-2」,把整条编排打成
 * failed:第 1 章正文已经落盘,却因为要插一个本来就存在的第 2 章而报错。
 * 重复 = 幂等重跑,不是错误——跳过已存在的,插剩下的。
 */
function validateContinuation(
  plan: WorkflowPlan,
  snapshot: WorkflowSnapshot,
  currentStep: WorkflowStepPlan,
  continuation: WorkflowStepContinuation,
  executors: ReadonlyMap<string, WorkflowStepExecutor>,
): WorkflowStepContinuation | null {
  if (continuation.steps.length === 0) {
    throw new Error(`Workflow step ${currentStep.id} continuation requires at least one step.`);
  }
  const currentIndex = plan.steps.findIndex((step) => step.id === currentStep.id);
  const anchorIndex = plan.steps.findIndex((step) => step.id === continuation.beforeStepId);
  if (anchorIndex < 0) {
    throw new Error(`Workflow step ${currentStep.id} continuation references unknown anchor ${continuation.beforeStepId}.`);
  }
  if (anchorIndex <= currentIndex) {
    throw new Error(`Workflow step ${currentStep.id} continuation anchor must follow the current step.`);
  }
  const anchor = snapshot.steps.find((step) => step.id === continuation.beforeStepId);
  if (anchor?.status !== "pending") {
    throw new Error(`Workflow continuation anchor ${continuation.beforeStepId} must be pending.`);
  }
  const ids = new Set(plan.steps.map((step) => step.id));
  const fresh: WorkflowStepPlan[] = [];
  for (const step of continuation.steps) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(step.id)) {
      throw new Error(`Invalid continuation step id ${step.id}.`);
    }
    // 已在计划里 = 上一次执行已经插过(本次是重跑),跳过而不是报错。
    if (ids.has(step.id)) continue;
    ids.add(step.id);
    if (!executors.has(executorKey(step.type, step.version))) {
      throw new Error(`No workflow executor registered for ${step.type}@${step.version}.`);
    }
    fresh.push(step);
  }
  if (fresh.length === 0) return null;
  return {
    beforeStepId: continuation.beforeStepId,
    steps: fresh.map((step) => ({
      ...step,
      input: structuredClone(step.input),
    })),
  };
}

function nextStep(
  plan: ReadonlyArray<WorkflowStepPlan>,
  snapshot: WorkflowSnapshot,
): WorkflowStepPlan | null {
  for (const step of plan) {
    const status = snapshot.steps.find((candidate) => candidate.id === step.id)?.status;
    if (status !== "confirmed" && status !== "cancelled") return step;
  }
  return null;
}

function isLastStep(plan: WorkflowPlan, step: WorkflowStepPlan): boolean {
  return plan.steps.at(-1)?.id === step.id;
}

function executorKey(type: string, version: number): string {
  return `${type}@${version}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}





function readEventString(value: unknown, name: string, eventId: string): string {
  if (typeof value !== "string" || !value) {
    throw new Error(`Workflow event ${eventId} contains invalid ${name}.`);
  }
  return value;
}

function readPositiveEventInteger(value: unknown, name: string, eventId: string): number {
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new Error(`Workflow event ${eventId} contains invalid ${name}.`);
  }
  return value as number;
}

/**
 * 重试时允许覆盖上一次尝试留下的产物。
 *
 * 产物不可变是对**已确认输出**的保护——那条路径在上面就返回了
 * （reusableOutput + verifyArtifacts 命中即复用）。能走到执行这一步，
 * 说明之前那次尝试没有确认，它写下的产物是半成品。
 *
 * 不允许覆盖的话，任何「写完产物但没来得及记事件」的中断都会把该步骤永久毒死：
 * 重试时模型输出不可能与上次逐字相同，于是每次都撞
 * 「already exists with different content」，重试多少次都过不去。
 * 实测一次优雅重启就让拆书卡死在第 32 批，之后三次尝试全部同样报错。
 *
 * 第一次尝试不放开——那时不该存在同名产物，撞上了才是真的异常。
 */
function retryArtifactWriter(
  writer: WorkflowArtifactWriter,
  attempt: number,
): WorkflowArtifactWriter {
  if (attempt <= 1) return writer;
  return {
    write: (request) => writer.write({ ...request, overwrite: true }),
    verify: (artifact) => writer.verify(artifact),
  };
}

/** A saved draft may still have unfinished effects; its paid checkpoints remain reusable. */
export function hasPendingStepEffects(output:Readonly<Record<string,unknown>>|null|undefined):boolean {
  const sync=output?.agentSync;
  return output?.pendingEffects===true || Boolean(sync&&typeof sync==='object'&&(sync as {ok?:unknown}).ok===false);
}

function reusableOutput(
  events: ReadonlyArray<PersistedWorkflowEvent>,
  stepId: string,
  fingerprint: string,
): { readonly artifacts: ReadonlyArray<ArtifactRef>; readonly output: Readonly<Record<string, unknown>> } | null {
  let matchingStart = false;
  let candidate: {
    readonly artifacts: ReadonlyArray<ArtifactRef>;
    readonly output: Readonly<Record<string, unknown>>;
  } | null = null;
  for (const event of events) {
    if (event.type === "step.started" && event.data.stepId === stepId) {
      matchingStart = event.data.fingerprint === fingerprint;
      candidate = null;
      continue;
    }
    if (matchingStart && event.type === "step.output-written" && event.data.stepId === stepId) {
      const artifacts = event.data.artifacts;
      const output = event.data.output;
      if (Array.isArray(artifacts) && output && typeof output === "object" && !Array.isArray(output)) {
        candidate = {
          artifacts: artifacts as unknown as ReadonlyArray<ArtifactRef>,
          output: output as Readonly<Record<string, unknown>>,
        };
      }
    }
    if (
      event.data.stepId === stepId
      && (event.type === "step.rejected" || event.type === "step.failed" || event.type === "step.stale")
    ) {
      matchingStart = false;
      candidate = null;
    }
  }
  return candidate&&!hasPendingStepEffects(candidate.output)?candidate:null;
}

/** 调用账本按书归集：创作步骤的 input 带 bookId。 */
function bookScope(input: Readonly<Record<string, unknown>>): { bookId?: string; chapterNumber?: number } {
  const bookId = input.bookId;
  const chapter = typeof input.chapterNumber === "string" ? Number(input.chapterNumber) : input.chapterNumber;
  return {
    ...(typeof bookId === "string" && bookId ? { bookId } : typeof bookId === "number" ? { bookId: String(bookId) } : {}),
    ...(typeof chapter === "number" && Number.isInteger(chapter) && chapter > 0 ? { chapterNumber: chapter } : {}),
  };
}

/**
 * 同一工作流已有推进在跑（本进程的另一次 advance，或别的实例持有租约）。
 * 这不是步骤失败：调用方应当放弃本次推进，交给正在跑的那一次，而不是把书标成出错。
 */
export class WorkflowBusyError extends Error {
  override readonly name = "WorkflowBusyError";
}
