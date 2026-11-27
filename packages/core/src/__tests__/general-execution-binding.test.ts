import { expect, it, vi } from "vitest";
import { GeneralAgentStore, type GeneralRunLease } from "../db/general-agent-store.js";

function fixture(changes: Record<string, unknown> = {}) {
  const old = { stepKey: "old", callId: "old-call", kind: "deconstruction", externalId: "old-external", resourceId: "source", state: "failed", metadata: { executionId: "old-cost" } };
  const current = { stepKey: "current", callId: "actual-call", kind: "deconstruction", externalId: "current-external", resourceId: "source", state: "pending", metadata: { model: "selected" } };
  const row = { id: "actual-run", owner_id: "owner", session_id: "actual-session", status: "running", lease_owner: "worker", lease_epoch: 2, valid: true,
    checkpoint: { externalTasks: [old, current] }, ...changes };
  const query = vi.fn(async (sql: string) => ({ rows: sql.includes("AS valid") ? [row] : [], rowCount: 1 }));
  const client = { query, release: vi.fn() };
  const store = new GeneralAgentStore({ connect: async () => client } as never);
  const lease = { id: "actual-run", ownerId: "owner", sessionId: "actual-session", worker: "worker", epoch: 2 } as GeneralRunLease;
  return { store, lease, query, old };
}
it("binds one actual execution to the matching current call and preserves the previous receipt", async () => {
  const { store, lease, query, old } = fixture();
  expect(await store.bindExternalTaskExecution(lease, "current", "new-cost")).toEqual({ sessionId: "actual-session", runId: "actual-run", callId: "actual-call" });
  const update = query.mock.calls.find(([sql]) => sql.startsWith("UPDATE agent_run"))!;
  const tasks = JSON.parse((update as unknown as [string, string[]])[1][1]!).externalTasks;
  expect(tasks[0]).toEqual(old);
  expect(tasks[1]).toMatchObject({ callId: "actual-call", metadata: { model: "selected", executionId: "new-cost" } });
});
it.each([{ valid: false }, { cancel_requested: true }])("retains the existing lost-lease / user-cancel boundary: %j", async changes => {
  const { store, lease, query } = fixture(changes);
  await expect(store.bindExternalTaskExecution(lease, "current", "new-cost")).rejects.toMatchObject({ code: changes.valid === false ? "LEASE_LOST" : "RUN_CANCELLED" });
  expect(query.mock.calls.some(([sql]) => sql.startsWith("UPDATE agent_run"))).toBe(false);
});
