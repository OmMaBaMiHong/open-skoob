import { expect, it, vi } from "vitest";
import { CreationLoopService, WorkflowHarness, projectWorkflow, type PersistedWorkflowEvent, type WorkflowEventInput } from "@skoob/core";
import { advanceInBackground, createCreationLoopControls } from "./creation-loop-routes.js";

vi.mock("@skoob/core/db", async original => ({ ...await original<typeof import("@skoob/core/db")>(),
  readBook: async () => ({ config: { creationLoop: { thinking: false } } }),
}));
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
function memoryEvents() {
  const rows: PersistedWorkflowEvent[] = [];
  let lease = false;
  return { rows, read: async () => rows, snapshot: async () => rows.length ? projectWorkflow(rows) : null,
    version: async () => rows.length,
    append: async (workflowId: string, version: number, events: WorkflowEventInput[]) => {
      expect(version).toBe(rows.length);
      for (const event of events) rows.push({ ...event, workflowId, sequence: rows.length + 1, id: `event-${rows.length + 1}`, occurredAt: new Date().toISOString() });
    },
    claim: async () => { if (lease) return false; lease = true; return true; },
    holdsLease: async () => lease, renewLease: async () => lease,
    releaseLease: async () => { lease = false; }, bindExecutionHost: async () => true,
  };
}

it("drains a paused old attempt before resume, keeps worldview selected and starts exactly one new attempt", async () => {
  const events = memoryEvents(), old = deferred(), next = deferred();
  let entered = 0, active = 0, peak = 0;
  const harness = new WorkflowHarness({ eventStore: events as never, artifactStore: {} as never, executors: [{
    type: "worldview", version: 1, fingerprint: () => "a".repeat(64),
    execute: async () => {
      const attempt = ++entered; active++; peak = Math.max(peak, active);
      try {
        await (attempt === 1 ? old.promise : next.promise);
        if (attempt === 1) throw new Error("old aborted transport finally settled");
        return { artifacts: [], output: { storyFrame: "续接已有8004字草稿" } };
      } finally { active--; }
    },
  }] });
  const loopId = "pause-drain-same-workflow", bookId = "pause-drain-book";
  await harness.start({ id: loopId, mode: "write", steps: [{ id: "worldview", type: "worldview", version: 1, input: { bookId }, requiresReview: true }] });
  const service = new CreationLoopService(harness), broadcast = vi.fn();
  const controls = createCreationLoopControls(service, { projectRoot: "/tmp", broadcast });
  advanceInBackground(bookId, loopId, service, broadcast, "/tmp", undefined, false);
  await vi.waitFor(() => expect(entered).toBe(1));
  expect(await controls.pause(bookId, loopId)).toMatchObject({ status: "paused", currentStepId: "worldview" });
  let returned = false;
  const resumed = controls.resume(bookId, loopId, false).finally(() => { returned = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(returned).toBe(false);
    expect(await service.status(loopId)).toMatchObject({ status: "paused", currentStepId: "worldview" });
    expect(events.rows.filter(row => row.type === "workflow.resumed")).toHaveLength(0);
  } finally { old.resolve(); }
  expect(await resumed).toMatchObject({ status: "running", currentStepId: "worldview" });
  await vi.waitFor(() => expect(entered).toBe(2));
  expect(peak).toBe(1);
  expect(events.rows.filter(row => row.type === "step.failed")).toHaveLength(0);
  expect(await service.status(loopId)).toMatchObject({ status: "running", currentStepId: "worldview", steps: [expect.objectContaining({ attempt: 2, status: "running" })] });
  next.resolve();
  await vi.waitFor(async () => expect(await service.status(loopId)).toMatchObject({ status: "awaiting_review", currentStepId: "worldview" }));
});

it("recovers the same worldview selection when replaying an old quick-resume stream whose current step was cleared", () => {
  const workflowId = "old-quick-resume";
  const plan = { id: workflowId, mode: "write", steps: [
    { id: "intent", type: "intent", version: 1, input: {}, requiresReview: false },
    { id: "worldview", type: "worldview", version: 1, input: {}, requiresReview: true },
  ] };
  const input: WorkflowEventInput[] = [
    { type: "workflow.created", data: { plan } }, { type: "step.confirmed", data: { stepId: "intent" } },
    { type: "step.started", data: { stepId: "worldview", attempt: 2, fingerprint: "a".repeat(64) } },
    { type: "workflow.paused", data: {} }, { type: "workflow.resumed", data: {} }, { type: "workflow.paused", data: {} },
  ];
  const rows = input.map((event, index) => ({ ...event, workflowId, sequence: index + 1, id: `event-${index}`, occurredAt: "2026-10-21T15:45:17Z" }));
  expect(projectWorkflow(rows)).toMatchObject({ status: "paused", currentStepId: "worldview", steps: [
    expect.objectContaining({ id: "intent", status: "confirmed" }), expect.objectContaining({ id: "worldview", status: "paused", attempt: 2 }),
  ] });
  expect(projectWorkflow([...rows, { type: "workflow.resumed", data: {}, workflowId, sequence: rows.length + 1, id: "ordinary-resume", occurredAt: "2026-10-21T15:46:00Z" }]))
    .toMatchObject({ status: "running", currentStepId: "worldview" });
});
