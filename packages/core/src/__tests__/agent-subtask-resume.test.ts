import { randomUUID } from "node:crypto";
import { createEmptyMemoryReadSnapshot } from "@skoob/memory/native";
import { afterEach, describe, expect, it } from "vitest";
import { AgentMemorySessionStore } from "../db/agent-memory-session-store.js";
import { AgentBudgetStore } from "../db/budget-store.js";
import { AgentSubtaskStore, delegatedChildId, delegationContinuationRef, subtaskDigest } from "../db/agent-subtask-store.js";
import { requirePool } from "../db/pool.js";
import type { DelegatedTaskSpec } from "../agent/delegation/contracts.js";

const pool = requirePool();
const tasks = new AgentSubtaskStore(pool);
const sessions = new AgentMemorySessionStore(pool);
const budgets = new AgentBudgetStore(pool);
const owners: string[] = [];
afterEach(async () => {
  for (const owner of owners.splice(0)) {
    await pool.query("DELETE FROM agent_memory_session_logicals WHERE owner_id=$1", [owner]);
    await pool.query("DELETE FROM agent_subtask_events WHERE task_id IN (SELECT slug FROM agent_subtasks WHERE owner_id=$1)", [owner]);
    await pool.query("DELETE FROM agent_budget_reservations WHERE owner_id=$1", [owner]);
    await pool.query("DELETE FROM agent_subtasks WHERE owner_id=$1", [owner]);
    await pool.query("DELETE FROM agent_root_budgets WHERE owner_id=$1", [owner]);
  }
});

async function fixture(memoryLifecycle = false) {
  const ownerId = randomUUID(); owners.push(ownerId);
  const spec: DelegatedTaskSpec = { taskId: randomUUID(),
    parent: { kind: "book-chat", sessionId: randomUUID(), messageId: "original-message", stepKey: "original-call" },
    context: { id: randomUUID(), ownerId, audience: { kind: "author" }, constraints: ["保留原著"], evidence: [], allowedToolNames: ["read_evidence"] },
    purpose: "research", instruction: "核对证据", systemPrompt: "只读", inputDigest: subtaskDigest("input"),
    modelBindingId: "selected/model", outputContract: "report", budgetRef: "original" };
  const root = await budgets.ensure(ownerId, spec.taskId, { maxRequests: 8, maxTokens: 1000, maxConcurrent: 2, maxRuntimeMs: 60000 });
  const memory = createEmptyMemoryReadSnapshot({ ownerId, domain: "task", domainId: spec.taskId, branchKey: "main" });
  const body = { ...(memoryLifecycle ? { memoryLifecycle: 1 as const, memory } : {}), schemaVersion: 1 as const, taskId: spec.taskId, rootTaskKey: "original-parent", budgetGrantId: root.id,
    scopeGrantId: `scope-${subtaskDigest({ taskId: spec.taskId, scope: spec.context, modelBindingId: spec.modelBindingId })}`,
    scope: spec.context, inputDigest: spec.inputDigest, modelBindingId: spec.modelBindingId, rules: spec.systemPrompt,
    objective: spec.instruction, outputContract: spec.outputContract, protectedInput: { content: "原输入", digest: subtaskDigest("原输入") } };
  await tasks.create(ownerId, spec, { ...body, packetDigest: subtaskDigest(body) });
  const lease = (await tasks.claim(ownerId, spec.taskId, "first-worker"))!;
  const binding = (await sessions.tryBind(lease, "same-logical-session"))!;
  const content = JSON.stringify({ type: "session", id: "native" }) + "\n";
  await sessions.withStorage(lease, binding, db => db.query("INSERT INTO omp_session_files(path,content,mtime_ms) VALUES($1,$2,$3)", [binding.path, content, Date.now()]));
  const checkpoint = await sessions.checkpoint(lease, binding, () => ({ nativeSessionId: "native", leafId: null }));
  await tasks.prepareTool(lease, "read-1", "read_evidence", { chapter: 1 });
  await tasks.finishTool(lease, "read-1", { text: "已经读取的原文" });
  const physical = randomUUID();
  await budgets.reserveForTask(lease, physical, 100);
  await budgets.finish(ownerId, root.id, physical, { status: "settled", actualTokens: 24 });
  await sessions.release(lease, binding);
  await tasks.complete(lease, { status: "partial", value: "已有结论", finishReason: "length", nativeSessionRef: checkpoint.reference,
    usage: [{ input: 20, output: 4, totalTokens: 24, cacheRead: 0, cacheWrite: 0 }] });
  return { ownerId, spec, lease, binding, checkpoint, root, content, task: await tasks.read(ownerId, spec.taskId) };
}

describe("explicit same-parent resume on PG", () => {
  it.each([
    { memory: true, key: "tool:memory:retain-1", name: "native_memory_retain", allowed: true },
    { memory: true, key: "tool:business-write", name: "native_memory_retain", allowed: false },
    { memory: true, key: "tool:memory:business-write", name: "save_chapter", allowed: false },
    { memory: false, key: "tool:memory:retain-1", name: "native_memory_retain", allowed: false },
  ])("recovers only legacy memory prepare gaps: $key/$name memory=$memory", async scenario => {
    const f = await fixture(scenario.memory);
    await pool.query("UPDATE agent_subtask_events SET event_key=$2,payload=payload||$3::jsonb WHERE task_id=$1 AND kind='tool'",
      [f.task.id, scenario.key, JSON.stringify({ name: scenario.name, status: "prepared" })]);
    if (scenario.allowed) {
      expect(await tasks.claimResume(f.task, f.checkpoint.reference, "memory-recovery")).toMatchObject({ epoch: 2 });
      const row = await pool.query("SELECT payload FROM agent_subtask_events WHERE task_id=$1 AND event_key=$2", [f.task.id, scenario.key]);
      expect(row.rows[0].payload.status).toBe("prepared"); // Preserve the historical gap, never invent a completed receipt.
    } else await expect(tasks.claimResume(f.task, f.checkpoint.reference, "unsafe-recovery")).rejects.toThrow("TOOL_RESULT_UNCERTAIN");
  });

  it("deduplicates the same new host command while preserving the original parent and fencing its ACK", async () => {
    const f = await fixture();
    const parent = { ...f.spec.parent, messageId: "next-message", stepKey: "next-call" } as typeof f.spec.parent;
    const ref = delegationContinuationRef(f.task.id, parent);
    const claims = await Promise.all([tasks.claimResume(f.task, f.checkpoint.reference, "a", { continuationParent: parent }),
      tasks.claimResume(f.task, f.checkpoint.reference, "b", { continuationParent: parent })]);
    expect(claims.filter(item => item.resumeClaimed)).toHaveLength(1);
    expect(claims.every(item => item.epoch === 2)).toBe(true);
    expect(await tasks.readContinuation(f.ownerId, f.task.id, ref)).toEqual({ parent, epoch: 2 });
    expect(await tasks.readContinuation("other-owner", f.task.id, ref)).toBeNull();
    expect(await tasks.listContinuations(f.ownerId, f.task.id)).toEqual([{ ref, parent, epoch: 2, attempt: 1 }]);
    expect(await tasks.listContinuations("other-owner", f.task.id)).toEqual([]);
    const lease = claims.find(item => item.resumeClaimed)!;
    expect(lease.spec.parent).toEqual(f.spec.parent);
    await tasks.complete(lease, { status: "completed", finishReason: "stop", value: "新轮交稿", usage: [] });
    await expect(tasks.consumed(f.ownerId, f.task.id, f.spec.inputDigest, "old-parent")).rejects.toThrow("SUBTASK_CONSUMPTION_CONFLICT");
    await expect(tasks.consumed(f.ownerId, f.task.id, f.spec.inputDigest, "old-parent", 2)).rejects.toThrow("SUBTASK_CONSUMPTION_CONFLICT");
    await expect(tasks.consumedContinuation(f.ownerId, f.task.id, f.spec.inputDigest, ref, f.spec.parent)).rejects.toThrow("SUBTASK_CONSUMPTION_CONFLICT");
    await tasks.consumedContinuation(f.ownerId, f.task.id, f.spec.inputDigest, ref, parent);
    await tasks.consumedContinuation(f.ownerId, f.task.id, f.spec.inputDigest, ref, parent);
    expect((await tasks.read(f.ownerId, f.task.id)).consumerRef).toContain("next-message:next-call");
    const replay = await tasks.claimResume(f.task, f.checkpoint.reference, "c", { continuationParent: parent });
    expect(replay).toMatchObject({ resumeClaimed: false, epoch: 2, status: "completed" });
    expect(await budgets.read(f.ownerId, f.root.id)).toMatchObject({ requestsUsed: 1, tokensSpent: "24" });
  });

  it("renews runtime after a delayed explicit continuation without resetting cumulative model usage", async () => {
    const f = await fixture();
    await pool.query("UPDATE agent_root_budgets SET created_at=clock_timestamp()-interval '25 minutes' WHERE slug=$1 AND owner_id=$2", [f.root.id, f.ownerId]);
    await expect(budgets.assertActive(f.ownerId, f.root.id)).rejects.toThrow("BUDGET_EXPIRED");

    const parent = { ...f.spec.parent, messageId: "after-long-wait", stepKey: "new-user-turn" } as typeof f.spec.parent;
    const lease = await tasks.claimResume(f.task, f.checkpoint.reference, "resume-worker", { continuationParent: parent });
    expect(lease).toMatchObject({ resumeClaimed: true, epoch: 2 });
    await expect(budgets.assertActive(f.ownerId, f.root.id)).resolves.toBeUndefined();

    const callId = randomUUID();
    await budgets.reserveForTask(lease, callId, 100);
    await budgets.finish(f.ownerId, f.root.id, callId, { status: "settled", actualTokens: 7 });
    expect(await budgets.read(f.ownerId, f.root.id)).toMatchObject({ requestsUsed: 2, tokensSpent: "31", status: "active" });

    await pool.query(`UPDATE agent_subtask_events SET created_at=clock_timestamp()-interval '25 minutes'
      WHERE task_id=$1 AND attempt=$2 AND event_key='resume:2'`, [f.task.id, f.task.attempt]);
    await expect(budgets.assertActive(f.ownerId, f.root.id)).rejects.toThrow("BUDGET_EXPIRED");
    expect(await tasks.claimResume(f.task, f.checkpoint.reference, "replay-worker", { continuationParent: parent }))
      .toMatchObject({ resumeClaimed: false, epoch: 2 });
    await expect(budgets.assertActive(f.ownerId, f.root.id)).rejects.toThrow("BUDGET_EXPIRED");
    expect(await tasks.listContinuations(f.ownerId, f.task.id)).toHaveLength(1);
  });

  it("keeps resumed descendants on the root continuation window and prevents child wakes from renewing it", async () => {
    const f = await fixture();
    await pool.query("UPDATE agent_root_budgets SET created_at=clock_timestamp()-interval '25 minutes' WHERE slug=$1", [f.root.id]);

    const continuation = { ...f.spec.parent, messageId: "continued", stepKey: "new-turn" } as typeof f.spec.parent;
    const resumedRoot = await tasks.claimResume(f.task, f.checkpoint.reference, "root-resume-worker", {
      continuationParent: continuation,
    });
    const childSpec = { ...structuredClone(resumedRoot.spec), taskId: delegatedChildId(resumedRoot, "child"),
      parent: { kind: "subtask" as const, taskId: resumedRoot.id, attempt: resumedRoot.attempt, callId: "child" },
      inputDigest: subtaskDigest([resumedRoot.id, "child"]), instruction: "核对续跑资料" };
    const childBody = { schemaVersion: 1 as const, taskId: childSpec.taskId, rootTaskKey: "original-parent",
      budgetGrantId: f.root.id, scopeGrantId: `scope-${subtaskDigest({ taskId: childSpec.taskId, scope: childSpec.context, modelBindingId: childSpec.modelBindingId })}`,
      scope: childSpec.context, inputDigest: childSpec.inputDigest, modelBindingId: childSpec.modelBindingId,
      rules: childSpec.systemPrompt, objective: childSpec.instruction, outputContract: childSpec.outputContract,
      protectedInput: resumedRoot.contextPacket!.protectedInput };
    const child = await tasks.createChild(resumedRoot, "child", childSpec, { ...childBody, packetDigest: subtaskDigest(childBody) });
    const childLease = (await tasks.claim(f.ownerId, child.id, "child-worker"))!;
    const childCall = randomUUID();
    await budgets.reserveForTask(childLease, childCall, 100);
    await budgets.finish(f.ownerId, f.root.id, childCall, { status: "settled", actualTokens: 5 });
    expect(await budgets.read(f.ownerId, f.root.id)).toMatchObject({ requestsUsed: 2, tokensSpent: "29", status: "active" });

    await pool.query(`UPDATE agent_subtask_events SET created_at=clock_timestamp()-interval '25 minutes'
      WHERE task_id=$1 AND attempt=$2 AND event_key='resume:2'`, [f.task.id, f.task.attempt]);
    await expect(budgets.assertActive(f.ownerId, f.root.id)).rejects.toThrow("BUDGET_EXPIRED");
    await expect(tasks.claimResume(childLease, "unapproved-checkpoint", "child-resume-worker", {
      parentLease: resumedRoot, wake: { callId: "wake", message: "继续核对" },
    })).rejects.toThrow("BUDGET_EXPIRED");
    expect(await tasks.listContinuations(f.ownerId, f.task.id)).toHaveLength(1);
    expect(await budgets.read(f.ownerId, f.root.id)).toMatchObject({ requestsUsed: 2, tokensSpent: "29", status: "expired" });
  });

  it("refuses a new parent from another conversation or entry kind", async () => {
    const f = await fixture();
    for (const parent of [
      { kind: "book-chat" as const, sessionId: "another-session", messageId: "new", stepKey: "new" },
      { kind: "general" as const, sessionId: (f.spec.parent as { sessionId: string }).sessionId, runId: "new", stepKey: "new" },
    ]) await expect(tasks.claimResume(f.task, f.checkpoint.reference, "worker", { continuationParent: parent })).rejects.toThrow("SUBTASK_CONTINUATION_SCOPE_MISMATCH");
    expect((await tasks.read(f.ownerId, f.task.id)).epoch).toBe(1);
  });

  it("requires a fresh book message for every continuation, while retaining exact-command replay", async () => {
    const f = await fixture();
    const original = f.spec.parent as Extract<typeof f.spec.parent, { kind: "book-chat" }>;
    await expect(tasks.claimResume(f.task, f.checkpoint.reference, "worker", {
      continuationParent: { ...original, stepKey: "another-tool-call" },
    })).rejects.toThrow("SUBTASK_CONTINUATION_NEW_MESSAGE_REQUIRED");
    const parent = { ...original, messageId: "next-message", stepKey: "next-call" };
    const lease = await tasks.claimResume(f.task, f.checkpoint.reference, "worker", { continuationParent: parent });
    const binding = (await sessions.tryBind(lease, "same-logical-session", f.checkpoint.reference))!;
    const checkpoint = await sessions.checkpoint(lease, binding, () => ({ nativeSessionId: "native", leafId: null }));
    await sessions.release(lease, binding);
    await tasks.complete(lease, { status: "partial", value: "待继续", finishReason: "length", usage: [], nativeSessionRef: checkpoint.reference });
    const current = await tasks.read(f.ownerId, f.task.id);
    for (const messageId of [original.messageId, parent.messageId]) {
      await expect(tasks.claimResume(current, checkpoint.reference, "worker", {
        continuationParent: { ...parent, messageId, stepKey: "yet-another-call" },
      })).rejects.toThrow("SUBTASK_CONTINUATION_NEW_MESSAGE_REQUIRED");
    }
    expect(await tasks.claimResume(current, checkpoint.reference, "worker", { continuationParent: parent }))
      .toMatchObject({ resumeClaimed: false, epoch: 2 });
    expect(await tasks.claimResume(current, checkpoint.reference, "worker", {
      continuationParent: { ...parent, messageId: "third-message", stepKey: "third-call" },
    })).toMatchObject({ resumeClaimed: true, epoch: 3 });
  });

  it("fences the old writer and restores the exact unconsumed checkpoint without repeating tools or resetting the grant", async () => {
    const f = await fixture();
    const lease = await tasks.claimResume(f.task, f.checkpoint.reference, "resumed-worker");
    expect(lease).toMatchObject({ id: f.task.id, attempt: 1, epoch: 2, rootBudgetId: f.root.id });
    const binding = (await sessions.tryBind(lease, "same-logical-session", f.checkpoint.reference))!;
    expect(binding.path).not.toBe(f.binding.path);
    expect(binding.restoredCheckpoint).toBe(f.checkpoint.reference);
    await sessions.withStorage(lease, binding, async db => {
      expect((await db.query("SELECT content FROM omp_session_files WHERE path=$1", [binding.path])).rows).toEqual([{ content: f.content }]);
    });
    await expect(sessions.withStorage(f.lease, f.binding, async () => {})).rejects.toThrow("SESSION_BINDING_INACTIVE");
    await expect(tasks.prepareTool(f.lease, "new", "read_evidence", {})).rejects.toThrow("SUBTASK_INACTIVE");
    expect(await tasks.prepareTool(lease, "read-1", "read_evidence", { chapter: 1 })).toEqual({ status: "completed", result: { text: "已经读取的原文" } });
    await expect(tasks.prepareTool(lease, "read-1", "read_evidence", { chapter: 2 })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
    expect(await budgets.read(f.ownerId, f.root.id)).toMatchObject({ requestsUsed: 1, tokensSpent: "24" });
    await tasks.complete(lease, { status: "completed", finishReason: "stop", value: "续核完成", usage: [] });
    expect((await tasks.events(f.ownerId, f.task.id)).filter(event => event.kind === "receipt")).toHaveLength(2);
  });

  it("grants only one of two simultaneous resume requests", async () => {
    const f = await fixture();
    const attempts = await Promise.allSettled([tasks.claimResume(f.task, f.checkpoint.reference, "worker-a"), tasks.claimResume(f.task, f.checkpoint.reference, "worker-b")]);
    expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter(result => result.status === "rejected")).toHaveLength(1);
    expect((await tasks.read(f.ownerId, f.task.id)).epoch).toBe(2);
  });

  it.each(["cancelled", "completed", "input", "checkpoint", "epoch", "expired", "unknown-tool", "unsettled-model"])("refuses %s recovery without changing the original receipt", async scenario => {
    const f = await fixture(); let reference = f.checkpoint.reference;
    if (scenario === "cancelled") await tasks.cancelSubtree(f.ownerId, f.task.id, "原父任务取消");
    if (scenario === "completed") await pool.query("UPDATE agent_subtasks SET status='completed' WHERE slug=$1", [f.task.id]);
    if (scenario === "input") f.task.spec.inputDigest = subtaskDigest("different");
    if (scenario === "checkpoint") reference = `session-pg:${randomUUID()}`;
    if (scenario === "epoch") f.task.epoch++;
    if (scenario === "expired") await pool.query("UPDATE agent_root_budgets SET created_at=clock_timestamp()-interval '1 hour' WHERE slug=$1", [f.root.id]);
    if (scenario === "unknown-tool") await pool.query("UPDATE agent_subtask_events SET payload=payload||'{\"status\":\"prepared\"}'::jsonb WHERE task_id=$1 AND kind='tool'", [f.task.id]);
    if (scenario === "unsettled-model") await pool.query("UPDATE agent_budget_reservations SET status='uncertain',actual_tokens=NULL WHERE owner_id=$1", [f.ownerId]);
    await expect(tasks.claimResume(f.task, reference, "resume-worker")).rejects.toThrow();
    expect((await tasks.read(f.ownerId, f.task.id)).epoch).toBe(1);
  });

  it("rejects a foreign logical session and an unapproved restore reference", async () => {
    const f = await fixture();
    const lease = await tasks.claimResume(f.task, f.checkpoint.reference, "resumed-worker");
    await expect(sessions.tryBind(lease, "changed-scope", f.checkpoint.reference)).rejects.toThrow("SESSION_RESUME_CHECKPOINT_MISMATCH");
    await expect(sessions.tryBind(lease, "same-logical-session", `session-pg:${randomUUID()}`)).rejects.toThrow("SESSION_RESUME_CHECKPOINT_MISMATCH");
  });

  it("does not let an old recovery observation overwrite a later epoch", async () => {
    const f = await fixture();
    const lease = await tasks.claimResume(f.task, f.checkpoint.reference, "resumed-worker");
    await pool.query("UPDATE agent_subtasks SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE slug=$1", [lease.id]);
    await tasks.reconcileExpired();
    expect(await tasks.recover(f.ownerId, f.task.id, f.task.attempt, f.task.spec.inputDigest, { ...f.task.result!, status: "completed" }, f.task.epoch)).toBe(false);
    expect((await tasks.read(f.ownerId, f.task.id)).status).toBe("uncertain");
  });
});
