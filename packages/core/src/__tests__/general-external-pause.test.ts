import { expect, it, vi } from "vitest";
import { GeneralAgentStore } from "../db/general-agent-store.js";
import { generalToolOutcome, generalWaitingStatus } from "../agent/interaction/execution-outcome.js";
import { generalTextResult } from "../agent/general/tools.js";

it("treats an explicit paused partial receipt as waiting for the user, consumed only by a later user continuation", () => {
  const receipt = generalTextResult({ status: "partial", paused: true, resumable: true });
  const message = { role: "toolResult" as const, toolCallId: "step", toolName: "tianwang_deconstruct_source", ...receipt, isError: false, timestamp: 1 };
  expect(generalToolOutcome(receipt)).toBe("waiting_user");
  expect(generalWaitingStatus([message])).toBe("waiting_user");
  expect(generalWaitingStatus([message, { role: "user", content: "继续原来的三十章", timestamp: 2 }])).toBeUndefined();
});

it.each([
  { paused: true, pending: false, cancelled: false, expected: "waiting_user" },
  { paused: false, pending: false, cancelled: false, expected: "queued" },
  { paused: null, pending: false, cancelled: false, expected: "queued" },
  { paused: true, pending: true, cancelled: false, expected: "queued" },
  { paused: true, pending: false, cancelled: true, expected: "cancelled" },
])("reconciles a paused parent with its actual user continuation/cancellation: %j", async ({ paused, pending, cancelled, expected }) => {
  const task = { stepKey: "step", callId: "call", kind: "deconstruction", externalId: "workflow", resourceId: "source", metadata: { thinking: false }, state: "running" };
  const row = { id: "run", owner_id: "owner", session_id: "session", revision: 1, status: "waiting_external", lease_owner: null, cancel_requested: cancelled,
    checkpoint: { thinking: false, externalTasks: [task], messages: [{ role: "toolResult", toolCallId: "step", toolName: "tianwang_deconstruct_source", content: [], details: { status: "waiting_external" }, isError: false, timestamp: 1 }] } };
  const query = vi.fn(async (sql: string, _params?: unknown[]) => ({ rowCount: sql.includes("FROM agent_input") ? Number(pending) : 1, rows: sql.includes("FROM agent_run") ? [row]
    : sql.includes("agent_session") ? [{ public_event_seq: 1 }] : [] }));
  const store = new GeneralAgentStore({ connect: async () => ({ query, release: vi.fn() }) } as never);
  const receipt = generalTextResult({ status: "partial", paused, resumable: true });
  expect(await store.reconcileExternalTask("owner", "run", 1, "step", { state: "succeeded", summary: "已有进度保留", receipt })).toBe(true);
  const update = query.mock.calls.find(([sql]) => sql.startsWith("UPDATE agent_run SET status="))!;
  expect(update[1]?.[1]).toBe(expected);
  const checkpoint = JSON.parse(String(update[1]?.[3]));
  expect(checkpoint.thinking).toBe(false);
  expect(checkpoint.externalTasks[0].metadata.thinking).toBe(false);
  expect(checkpoint.messages[0].details).toMatchObject({ status: "partial", paused });
});
