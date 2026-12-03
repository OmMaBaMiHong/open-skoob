export type WorkflowMode = "write" | "deconstruct" | "simulate" | "seed" | "index";

export type WorkflowStatus =
  | "queued"
  | "running"
  | "awaiting_review"
  | "paused"
  | "succeeded"
  | "failed"
  | "cancelled";

export type WorkflowStepStatus =
  | "pending"
  | "running"
  | "completed"
  | "awaiting_review"
  | "confirmed"
  | "stale"
  | "rejected"
  | "failed"
  | "paused"
  | "cancelled";

export type WorkflowEventType =
  | "workflow.created"
  | "workflow.started"
  | "workflow.paused"
  | "workflow.resumed"
  | "workflow.succeeded"
  | "workflow.cancelled"
  | "workflow.steps-inserted"
  | "workflow.chapter-plans-linked"
  | "step.started"
  | "step.usage-recorded"
  | "step.output-written"
  | "step.awaiting-review"
  | "step.confirmed"
  | "step.revised"
  | "step.stale"
  | "step.rejected"
  | "step.failed";

export interface WorkflowStepPlan {
  readonly id: string;
  readonly type: string;
  readonly version: number;
  readonly input: Readonly<Record<string, unknown>>;
  readonly requiresReview: boolean;
}

export interface WorkflowUsage {
  readonly tokens: number;
  readonly costUsd: number;
  readonly costStatus?: "unpriced";
  readonly unpricedCostReasons?: ReadonlyArray<string>;
}

export interface WorkflowGeneration<Value> {
  readonly value: Value;
  readonly usage: WorkflowUsage;
}

export interface WorkflowPlan {
  readonly id: string;
  readonly mode: WorkflowMode;
  readonly steps: ReadonlyArray<WorkflowStepPlan>;
}

export interface ArtifactRef {
  readonly id: string;
  readonly workflowId: string;
  readonly stepId: string;
  readonly kind: string;
  /**
   * 对象存储的键，**不是本机路径**。
   *
   * 原来这里叫 path，装的是绝对路径，还被原样写进 workflow_events——
   * 换台机器那些事件指向的文件全都不存在。名字改掉是为了让下一个人
   * 不会再往里塞一个本机路径。
   */
  readonly key: string;
  readonly sha256: string;
  readonly schemaVersion: number;
  readonly size: number;
}

export interface ArtifactWriteRequest {
  readonly workflowId: string;
  readonly stepId: string;
  readonly artifactId: string;
  readonly kind: string;
  readonly schemaVersion: number;
  readonly relativePath: string;
  readonly content: string | Uint8Array;
  /** 重跑步骤(reject/resume 后同 stepId 重生成)时允许覆盖已存在的不同内容。 */
  readonly overwrite?: boolean;
}

export interface WorkflowArtifactWriter {
  write(request: ArtifactWriteRequest): Promise<ArtifactRef>;
  verify(artifact: ArtifactRef): Promise<boolean>;
}

export interface WorkflowStepContext {
  /** Events already read under the execution lease, before this attempt started. */
  readonly previousStepEvents?: ReadonlyArray<PersistedWorkflowEvent>;
  readonly workflowId: string;
  readonly stepId: string;
  readonly attempt: number;
  readonly signal: AbortSignal;
  readonly artifacts: WorkflowArtifactWriter;
  readonly requestId?: string;
  readonly retryProviderRequest?: boolean;
  /** 持久化边界重新核对租约、步骤尝试和暂停/取消；旧调用方可不提供。 */
  readonly assertActive?: () => Promise<void>;
  recordUsage(usage: WorkflowUsage): void;
}

export interface WorkflowStepContinuation {
  readonly beforeStepId: string;
  readonly steps: ReadonlyArray<WorkflowStepPlan>;
  readonly preserveAnchorState?: boolean;
}

/** Return to the existing prerequisite, then resume the requesting step under its original plan. */
export class WorkflowStepPrerequisite extends Error {
  constructor(readonly stepId: string, readonly details: Readonly<Record<string, unknown>>, message: string) {
    super(message);
  }
}

export interface WorkflowStepResult {
  readonly artifacts: ReadonlyArray<ArtifactRef>;
  readonly output: Readonly<Record<string, unknown>>;
  readonly usage?: WorkflowUsage;
  readonly continuation?: WorkflowStepContinuation;
}

export interface WorkflowStepExecutor {
  readonly type: string;
  readonly version: number;
  fingerprint(input: Readonly<Record<string, unknown>>): string;
  execute(
    context: WorkflowStepContext,
    input: Readonly<Record<string, unknown>>,
  ): Promise<WorkflowStepResult>;
}

export interface WorkflowEventInput {
  readonly id?: string;
  readonly type: WorkflowEventType;
  readonly occurredAt?: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly causationId?: string;
  readonly correlationId?: string;
}

export interface PersistedWorkflowEvent {
  readonly id: string;
  readonly workflowId: string;
  readonly sequence: number;
  readonly type: WorkflowEventType;
  readonly occurredAt: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly causationId: string | null;
  readonly correlationId: string | null;
}

export interface WorkflowStepSnapshot {
  readonly id: string;
  readonly type: string;
  readonly version: number;
  readonly status: WorkflowStepStatus;
  readonly attempt: number;
  readonly startedAt?: string;
  readonly fingerprint: string | null;
  readonly sourceDigest: string | null;
  readonly artifacts: ReadonlyArray<ArtifactRef>;
  readonly output: Readonly<Record<string, unknown>> | null;
  readonly error: string | null;
  readonly reviewFeedback: string | null;
  readonly usage: WorkflowUsage;

}

export interface WorkflowSnapshot {
  readonly workflowId: string;
  readonly mode: WorkflowMode;
  readonly createdAt: string;
  readonly version: number;
  readonly status: WorkflowStatus;
  readonly currentStepId: string | null;
  readonly usage?: WorkflowUsage;
  readonly steps: ReadonlyArray<WorkflowStepSnapshot>;
}

export interface WorkflowReview {
  readonly decision: "confirm" | "reject";
  readonly feedback?: string;
}
