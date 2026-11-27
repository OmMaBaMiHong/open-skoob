import { expect, it, vi } from "vitest";
import { PgWorkflowEventStore } from "../workflow/pg-event-store.js";
import { projectWorkflow } from "../workflow/projection.js";
import type { PersistedWorkflowEvent, WorkflowEventInput } from "../workflow/contracts.js";

function history(): PersistedWorkflowEvent[] {
  const workflowId = "same-paused-workflow";
  const input: WorkflowEventInput[] = [
    { type: "workflow.created", data: { plan: { id: workflowId, mode: "write", steps: [
      { id: "intent", type: "intent", version: 1, input: {}, requiresReview: false },
      { id: "worldview", type: "worldview", version: 1, input: {}, requiresReview: true },
    ] } } }, { type: "step.confirmed", data: { stepId: "intent" } },
    { type: "step.started", data: { stepId: "worldview", attempt: 2, fingerprint: "a".repeat(64) } },
    { type: "workflow.paused", data: {} }, { type: "workflow.resumed", data: {} }, { type: "workflow.paused", data: {} },
  ];
  return input.map((event, index) => ({ ...event, id: `event-${index}`, workflowId, sequence: index + 1, occurredAt: "2026-10-21T15:45:17.000Z" }));
}

it.each(["paused", "running"] as const)("reads a legacy cached %s attempted step from history without rewriting state, artifacts or events", async status => {
  const events = history();
  const original = structuredClone(events);
  const cached = { ...projectWorkflow(events), status, currentStepId: null,
    steps: projectWorkflow(events).steps.map(step => step.id === "worldview" ? { ...step, status: "pending" } : step) };
  const originalCache = structuredClone(cached);
  const query = vi.fn(async (sql: string) => sql.includes("SELECT snapshot_json") ? { rows: [{ snapshot_json: cached }] } : { rows: events.map(event => ({
    event_id: event.id, workflow_id: event.workflowId, sequence: event.sequence, type: event.type, occurred_at: event.occurredAt, data_json: JSON.stringify(event.data), causation_id: null, correlation_id: null,
  })) });
  const store = new PgWorkflowEventStore({ pool: { query } as never });
  expect(await store.snapshot(events[0]!.workflowId)).toMatchObject({ status: "paused", currentStepId: "worldview", steps: [
    expect.objectContaining({ id: "intent", status: "confirmed" }), expect.objectContaining({ id: "worldview", status: "paused", attempt: 2 }),
  ] });
  expect(query).toHaveBeenCalledTimes(2);
  expect(query.mock.calls.every(([sql]) => sql.trimStart().startsWith("SELECT"))).toBe(true);
  expect(events).toEqual(original);
  expect(cached).toEqual(originalCache);
});

it("keeps a healthy paused snapshot on the indexed cache read", async () => {
  const events = history(), cached = projectWorkflow(events);
  const query = vi.fn(async () => ({ rows: [{ snapshot_json: cached }] }));
  const store = new PgWorkflowEventStore({ pool: { query } as never });
  expect(await store.snapshot(events[0]!.workflowId)).toBe(cached);
  expect(query).toHaveBeenCalledOnce();
});

it("clears failed step status and error immediately when workflow.resumed is appended", () => {
  const workflowId = "failed-resume-workflow";
  const input: WorkflowEventInput[] = [
    { type: "workflow.created", data: { plan: { id: workflowId, mode: "write", steps: [
      { id: "intent", type: "intent", version: 1, input: {}, requiresReview: false },
      { id: "outline", type: "outline", version: 1, input: {}, requiresReview: true },
    ] } } },
    { type: "step.confirmed", data: { stepId: "intent" } },
    { type: "step.started", data: { stepId: "outline", attempt: 1, fingerprint: "a".repeat(64) } },
    { type: "step.failed", data: { stepId: "outline", attempt: 1, fingerprint: "a".repeat(64), error: "上游超时" } },
    { type: "workflow.resumed", data: { source: "user" } },
  ];
  const events = input.map((event, index) => ({ ...event, id: `event-${index}`, workflowId, sequence: index + 1, occurredAt: "2026-11-25T23:00:00.000Z" }));
  expect(projectWorkflow(events)).toMatchObject({
    status: "running",
    currentStepId: "outline",
    steps: [
      expect.objectContaining({ id: "intent", status: "confirmed" }),
      expect.objectContaining({ id: "outline", status: "pending", error: null, output: null, artifacts: [] }),
    ],
  });
});
