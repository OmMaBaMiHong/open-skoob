import type { WorkflowEventInput, WorkflowEventType } from "./contracts.js";

export interface WorkflowExecutionModel {
  readonly ownerId: string;
  readonly service: string;
  readonly model: string;
}

export const modelSelectionEvents: readonly WorkflowEventType[] = [
  "workflow.created", "step.started", "step.confirmed", "step.rejected", "step.revised",
];

export function recordsExecutionModel(event: WorkflowEventInput): boolean {
  return modelSelectionEvents.includes(event.type)
    || (event.type === "workflow.resumed" && event.data.source === "user");
}
