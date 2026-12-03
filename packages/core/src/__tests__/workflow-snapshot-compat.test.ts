import { expect, it, vi } from "vitest";
import { PgWorkflowEventStore } from "../workflow/pg-event-store.js";
import { projectWorkflow, slimStepOutputForStorage } from "../workflow/projection.js";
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

it("reads a legacy workflow from events without changing state during a read-only poll", async () => {
  const events = history();
  const original = structuredClone(events);
  const projected = projectWorkflow(events);
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("FROM workflow_streams")) {
      return { rows: [{
        workflow_id: projected.workflowId,
        version: projected.version,
        projection_version: projected.version - 1,
        mode: projected.mode,
        created_at: projected.createdAt,
        status: "paused",
        current_step_id: null,
        usage_json: projected.usage,
        step: null,
      }] };
    }
    return {
      rows: events.map((event) => ({
        event_id: event.id,
        workflow_id: event.workflowId,
        sequence: event.sequence,
        type: event.type,
        occurred_at: event.occurredAt,
        data_json: JSON.stringify(event.data),
        causation_id: null,
        correlation_id: null,
      })),
    };
  });
  const store = new PgWorkflowEventStore({ pool: { query } as never });
  expect(await store.snapshot(projected.workflowId, { backfill: false })).toEqual(projected);
  expect(query).toHaveBeenCalledTimes(2);
  expect(query.mock.calls.every(([sql]) => sql.trimStart().startsWith("SELECT"))).toBe(true);
  expect(events).toEqual(original);
});

it("reads a consistent workflow and its step rows in a single query", async () => {
  const projected = projectWorkflow(history());
  const query = vi.fn(async (_sql: string) => ({
    rows: projected.steps.map((step) => ({
      workflow_id: projected.workflowId,
      version: projected.version,
      projection_version: projected.version,
      mode: projected.mode,
      created_at: projected.createdAt,
      status: projected.status,
      current_step_id: projected.currentStepId,
      usage_json: projected.usage,
      step: {
        step_id: step.id,
        type: step.type,
        step_version: step.version,
        status: step.status,
        attempt: step.attempt,
        started_at: step.startedAt ?? null,
        fingerprint: step.fingerprint,
        source_digest: step.sourceDigest,
        artifacts_json: step.artifacts,
        output_json: step.output,
        error: step.error,
        review_feedback: step.reviewFeedback,
        usage_json: step.usage,
      },
    })),
  }));
  const store = new PgWorkflowEventStore({ pool: { query } as never });
  expect(await store.snapshot(projected.workflowId)).toEqual(projected);
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls.some(([sql]) => sql.includes("workflow_events") || sql.includes("snapshot_json"))).toBe(false);
});

it("strips duplicate prose, reviewEvidence and relations from confirmed chapter_write step rows while keeping metadata", () => {
  const raw = {
    content: "一万五千字正文".repeat(1000),
    wordCount: 7000,
    title: "第347章 终末邮差",
    reviewEvidence: { sourceDigest: "a".repeat(64), reviews: [{ observations: [{ description: "长审稿记录" }] }] },
    relations: [{ from: "主角", to: "邮局", kind: "对抗" }],
    reviewEvidenceRefs: [{ taskId: "subtask-1", inputDigest: "b".repeat(64), sourceDigest: "a".repeat(64) }],
    agentSync: { ok: true },
    graphSync: { ok: true },
  };
  // Pending review still retains output until confirmed
  expect(slimStepOutputForStorage("chapter_write", "awaiting_review", raw)).toBe(raw);
  // Confirmed chapter_write strips heavy duplicate fields
  const slimmed = slimStepOutputForStorage("chapter_write", "confirmed", raw);
  expect(slimmed).toEqual({
    wordCount: 7000,
    title: "第347章 终末邮差",
    reviewEvidenceRefs: [{ taskId: "subtask-1", inputDigest: "b".repeat(64), sourceDigest: "a".repeat(64) }],
    agentSync: { ok: true },
    graphSync: { ok: true },
  });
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
