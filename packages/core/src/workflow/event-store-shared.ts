/**
 * 事件存储的公共约定 —— 事件类型白名单、标识符/时间戳校验、版本冲突错误。
 *
 * 抽出来是为了让存储实现只剩「怎么读写」这一件事。校验规则若各实现各写一份，
 * 迟早出现一边收下、另一边读不出来的数据。
 */
import type { WorkflowEventType } from "./contracts.js";

export const WORKFLOW_EVENT_TYPES = new Set<WorkflowEventType>([
  "workflow.created",
  "workflow.started",
  "workflow.paused",
  "workflow.resumed",
  "workflow.succeeded",
  "workflow.cancelled",
  "workflow.steps-inserted",
  "workflow.chapter-plans-linked",
  "step.started",
  "step.usage-recorded",
  "step.output-written",
  "step.awaiting-review",
  "step.confirmed",
  "step.revised",
  "step.stale",
  "step.rejected",
  "step.failed",
]);

export function isWorkflowEventType(value: string): value is WorkflowEventType {
  return WORKFLOW_EVENT_TYPES.has(value as WorkflowEventType);
}

export function assertTimestamp(value: string, name: string): void {
  const timestamp = new Date(value);
  if (!value || Number.isNaN(timestamp.getTime()) || timestamp.toISOString() !== value) {
    throw new Error(`${name} must be a canonical ISO timestamp.`);
  }
}

export function assertIdentifier(value: string, name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new Error(`${name} contains unsupported characters: ${JSON.stringify(value)}.`);
  }
}

export function assertPositiveLease(leaseMs: number): void {
  if (!Number.isInteger(leaseMs) || leaseMs < 1) {
    throw new Error("leaseMs must be a positive integer.");
  }
}

/**
 * 乐观并发冲突。
 *
 * 两个进程同时推进同一个工作流时，后写的那个必须失败，
 * 而不是把事件插在错误的位置上。
 */
export class WorkflowVersionConflictError extends Error {
  readonly workflowId: string;
  readonly expectedVersion: number;
  readonly actualVersion: number;

  constructor(workflowId: string, expectedVersion: number, actualVersion: number) {
    super(`Workflow ${workflowId} version conflict: expected ${expectedVersion}, actual ${actualVersion}.`);
    this.name = "WorkflowVersionConflictError";
    this.workflowId = workflowId;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}
