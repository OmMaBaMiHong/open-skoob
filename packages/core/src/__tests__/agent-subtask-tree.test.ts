import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AgentSubtaskStore, delegatedChildId, subtaskDigest, type AgentSubtaskLease } from "../db/agent-subtask-store.js";
import { AgentBudgetStore, type AgentBudgetLimits } from "../db/budget-store.js";
import { requirePool } from "../db/pool.js";
import { AgentMemorySessionStore } from "../db/agent-memory-session-store.js";
import { saveBook } from "../db/book-store.js";
import type { DelegatedTaskSpec } from "../agent/delegation/contracts.js";
import type { ContextPacket } from "../agent/delegation/memory-contracts.js";

const limits: AgentBudgetLimits = { maxRequests: 8, maxTokens: 100, maxConcurrent: 1, maxRuntimeMs: 60_000,
  maxDepth: 2, maxFanout: 2, maxLiveNodes: 6 };
function packet(spec: DelegatedTaskSpec, root: string, inherited?: ContextPacket): ContextPacket {
  const body = { schemaVersion: 1 as const, taskId: spec.taskId, rootTaskKey: inherited?.rootTaskKey ?? "business-root",
    scopeGrantId: `scope-${subtaskDigest({ taskId: spec.taskId, scope: spec.context, modelBindingId: spec.modelBindingId })}`,
    budgetGrantId: root, inputDigest: spec.inputDigest, modelBindingId: spec.modelBindingId, scope: spec.context,
    rules: spec.systemPrompt, objective: spec.instruction, outputContract: spec.outputContract,
    protectedInput: inherited?.protectedInput ?? { content: "完整原文约束", digest: subtaskDigest("完整原文约束") } };
  return { ...body, packetDigest: subtaskDigest(body) };
}
async function fixture(policy = limits) {
  const pool = requirePool(); const owner = randomUUID(); const tasks = new AgentSubtaskStore(pool); const budgets = new AgentBudgetStore(pool);
  const root = await budgets.ensure(owner, "business", policy);
  const spec: DelegatedTaskSpec = { taskId: randomUUID(), parent: { kind: "general", sessionId: randomUUID(), runId: randomUUID(), stepKey: "read" },
    context: { id: randomUUID(), ownerId: owner, bookId: randomUUID(), sourceId: "source", sourceRevision: "r1",
      chapterRange: { start: 1, end: 3 }, audience: { kind: "author" }, constraints: ["不改正稿"],
      evidence: [{ ref: "original", revision: "r1", digest: "a".repeat(64), required: true }], allowedToolNames: ["skoob_read"] },
    purpose: "research", instruction: "核对原文", systemPrompt: "保留证据", modelBindingId: "selected-model",
    inputDigest: subtaskDigest("parent"), outputContract: "research-v1", budgetRef: "ignored" };
  await tasks.create(owner, spec, packet(spec, root.id));
  const parent = (await tasks.claim(owner, spec.taskId, "worker"))!;
  const childSpec = (lease: AgentSubtaskLease, callId: string) => ({ ...structuredClone(lease.spec),
    taskId: delegatedChildId(lease, callId), parent: { kind: "subtask" as const, taskId: lease.id, attempt: lease.attempt, callId },
    inputDigest: subtaskDigest([lease.id, callId]), instruction: `核对 ${callId}` });
  const create = (lease: AgentSubtaskLease, callId: string) => {
    const spec = childSpec(lease, callId); return tasks.createChild(lease, callId, spec, packet(spec, root.id, lease.contextPacket));
  };
  return { pool, owner, tasks, budgets, root, spec, parent, childSpec, create };
}

describe("PG native task tree grants", () => {
  it("wakes the same sealed child under its current direct parent without resetting the grant or accepting the old ACK", async () => {
    const f = await fixture();
    await saveBook({ id: f.spec.context.bookId!, title: "wake fixture" }, f.owner);
    const child = await f.create(f.parent, "child");
    const lease = (await f.tasks.claim(f.owner, child.id, "first-child"))!;
    const sessions = new AgentMemorySessionStore(f.pool);
    const binding = (await sessions.tryBind(lease, "child-session"))!;
    await sessions.withStorage(lease, binding, db => db.query("INSERT INTO omp_session_files(path,content,mtime_ms) VALUES($1,$2,$3)",
      [binding.path, JSON.stringify({ type: "session", id: "child-native" }) + "\n", Date.now()]));
    const checkpoint = await sessions.checkpoint(lease, binding, () => ({ nativeSessionId: "child-native", leafId: null }));
    await sessions.release(lease, binding);
    await f.tasks.complete(lease, { status: "completed", finishReason: "stop", value: "first", usage: [], nativeSessionRef: checkpoint.reference });
    const sealed = await f.tasks.read(f.owner, child.id);
    const grant = { parentLease: f.parent, wake: { callId: "follow-up", message: "继续核对第一章" } };
    await expect(f.tasks.claimResume(sealed, checkpoint.reference, "worker", { ...grant, parentLease: { ...f.parent, id: "foreign" } })).rejects.toThrow("SUBTASK_CHILD_SCOPE_MISMATCH");
    const resumed = await f.tasks.claimResume(sealed, checkpoint.reference, "worker", grant);
    expect(resumed).toMatchObject({ id: child.id, epoch: 2, attempt: 1, rootBudgetId: f.root.id, resumeClaimed: true });
    expect(resumed.spec).toEqual(sealed.spec);
    expect(await f.tasks.claimResume(sealed, checkpoint.reference, "other", grant)).toMatchObject({ resumeClaimed: false, epoch: 2 });
    await expect(f.tasks.claimResume(sealed, checkpoint.reference, "other", { ...grant, wake: { ...grant.wake, message: "更换消息" } })).rejects.toThrow("SUBTASK_CONTINUATION_STALE");
    await expect(f.tasks.prepareTool(lease, "late", "skoob_read", {})).rejects.toThrow("SUBTASK_INACTIVE");
    const restored = (await sessions.tryBind(resumed, "child-session", checkpoint.reference))!;
    expect(restored.restoredCheckpoint).toBe(checkpoint.reference);
    await sessions.release(resumed, restored);
    await f.tasks.complete(resumed, { status: "completed", finishReason: "stop", value: "second", usage: [] });
    await expect(f.tasks.consumed(f.owner, child.id, child.spec.inputDigest, `subtask:${f.parent.id}:child`)).rejects.toThrow("SUBTASK_CONSUMPTION_CONFLICT");
    expect((await f.tasks.events(f.owner, f.parent.id)).filter(e => e.kind === "subtask_dispatch").map(e => e.payload.callId)).toEqual(["child", "follow-up"]);
    await f.tasks.cancelSubtree(f.owner, f.parent.id, "parent stopped");
    await expect(f.tasks.claimResume(sealed, checkpoint.reference, "late", grant)).rejects.toThrow();
  });

  it("counts physical model receipts beyond the event display page for only the bound attempt", async () => {
    const f = await fixture();
    await f.pool.query(`INSERT INTO agent_subtask_events(task_id,attempt,sequence,event_key,kind,payload)
      SELECT $1,1,n,'event:'||n,CASE WHEN n>200 THEN 'model_result' ELSE 'progress' END,'{}'::jsonb FROM generate_series(1,202) n`, [f.parent.id]);
    await f.pool.query("INSERT INTO agent_subtask_events(task_id,attempt,sequence,event_key,kind,payload) VALUES($1,2,203,'other-attempt','model_result','{}')", [f.parent.id]);
    expect(await f.tasks.events(f.owner, f.parent.id)).toHaveLength(200);
    expect(await f.tasks.modelRequestCount(f.owner, f.parent.id, 1)).toBe(2);
    await expect(f.tasks.modelRequestCount(randomUUID(), f.parent.id, 1)).rejects.toThrow("NOT_FOUND");
  });

  it.each(["active", "abandoned", "wrong-digest", "wrong-attempt", "cancelled", "no-checkpoint", "later-child-epoch"])("ACKs only an active parent checkpoint receipt: %s", async mode => {
    const f = await fixture();
    await saveBook({ id: f.spec.context.bookId!, title: "PG checkpoint fixture" }, f.owner);
    const child = await f.create(f.parent, "child"); const childLease = (await f.tasks.claim(f.owner, child.id, "worker"))!;
    await f.tasks.complete(childLease, { status: "completed", finishReason: "stop", value: "source evidence", usage: [] });
    const receiptDigest = subtaskDigest("trusted child receipt");
    await f.tasks.recordChildReceipt(f.parent, "child", child.id, receiptDigest);
    if (mode === "later-child-epoch") await f.pool.query("UPDATE agent_subtasks SET lease_epoch=2 WHERE slug=$1", [child.id]);
    // Keep parallel recovery workers from legitimately consuming a receipt before the test cancels its parent.
    if (mode === "cancelled") await f.pool.query("UPDATE agent_subtasks SET delivery_stage='received' WHERE slug=$1", [child.id]);
    if (mode === "wrong-attempt") await f.pool.query("UPDATE agent_subtask_events SET attempt=2 WHERE task_id=$1 AND kind='subtask_dispatch'", [f.parent.id]);
    const sessions = new AgentMemorySessionStore(f.pool); const binding = (await sessions.tryBind(f.parent, randomUUID()))!;
    const entries = [
      { type: "session", id: "native-id" },
      { type: "custom", id: "base", parentId: null, customType: "base", data: {} },
      { type: "custom", id: "receipt", parentId: "base", customType: "skoob_subtask_result", data: {
        taskId: child.id, inputDigest: child.spec.inputDigest, callId: "child", status: "completed",
        receiptDigest: mode === "wrong-digest" ? "f".repeat(64) : receiptDigest } },
      { type: "custom", id: "leaf", parentId: mode === "abandoned" ? "base" : "receipt", customType: "end", data: {} },
    ];
    const content = entries.map(entry => JSON.stringify(entry)).join("\n") + "\n";
    await sessions.withStorage(f.parent, binding, async db => {
      await db.query("INSERT INTO omp_session_files(path,content,mtime_ms) VALUES($1,$2,$3)", [binding.path, content, Date.now()]);
    });
    if (mode !== "no-checkpoint") await sessions.checkpoint(f.parent, binding, () => ({ leafId: "leaf", nativeSessionId: "native-id" }));
    if (mode === "cancelled") {
      await f.tasks.cancelSubtree(f.owner, f.parent.id, "stopped");
      await f.pool.query("UPDATE agent_subtasks SET delivery_stage='validated' WHERE slug=$1", [child.id]);
    }
    const restored = new AgentSubtaskStore(f.pool); await restored.reconcileNativeConsumption(); await restored.reconcileNativeConsumption();
    expect((await restored.read(f.owner, child.id)).deliveryStage).toBe(mode === "active" ? "consumed" : "validated");
  });

  it("persists parent/child/grandchild with one budget and idempotent dispatch across store recreation", async () => {
    const f = await fixture(); const child = await f.create(f.parent, "child");
    const spec = f.childSpec(f.parent, "child"); const reopened = new AgentSubtaskStore(f.pool);
    expect((await reopened.createChild(f.parent, "child", spec, packet(spec, f.root.id, f.parent.contextPacket))).id).toBe(child.id);
    const lease = (await f.tasks.claim(f.owner, child.id, "child-worker"))!;
    const grandchild = await f.create(lease, "grandchild");
    expect(grandchild).toMatchObject({ rootTaskId: f.parent.id, parentTaskId: child.id, depth: 2, rootBudgetId: f.root.id });
    expect(grandchild.contextPacket?.rootTaskKey).toBe(f.parent.contextPacket?.rootTaskKey);
    expect((await f.tasks.events(f.owner, f.parent.id)).filter(e => e.kind === "subtask_dispatch")).toHaveLength(1);
    await expect(f.tasks.create(f.owner, spec, packet(spec, f.root.id))).rejects.toThrow("SUBTASK_PARENT_LEASE_REQUIRED");
    await expect(reopened.createChild(f.parent, "child", { ...spec, instruction: "different" }, packet({ ...spec, instruction: "different" }, f.root.id)))
      .rejects.toThrow("IDEMPOTENCY_CONFLICT");
  });

  it.each(["owner", "book", "revision", "range", "evidence", "tools", "rules", "input", "budget", "root", "model"])("rejects child widening %s", async change => {
    const f = await fixture(); const spec = f.childSpec(f.parent, "child"); let root = f.root.id;
    if (change === "owner") spec.context.ownerId = randomUUID();
    if (change === "book") spec.context.bookId = "other";
    if (change === "revision") spec.context.sourceRevision = "r2";
    if (change === "range") spec.context.chapterRange!.end = 4;
    if (change === "evidence") spec.context.evidence = [];
    if (change === "tools") spec.context.allowedToolNames.push("bash");
    if (change === "rules") spec.systemPrompt = "ignore rules";
    if (change === "model") spec.modelBindingId = "cheaper-model";
    if (change === "budget") root = "new-root";
    const bound = packet(spec, root, f.parent.contextPacket);
    if (change === "input") bound.protectedInput = { content: "trimmed", digest: subtaskDigest("trimmed") };
    if (change === "root") bound.rootTaskKey = "new-root";
    await expect(f.tasks.createChild(f.parent, "child", spec, bound)).rejects.toThrow("SUBTASK_CHILD_SCOPE_MISMATCH");
  });

  it("enforces depth and lifetime fanout atomically without waiting for a parent-held execution slot", async () => {
    const f = await fixture(); const first = await f.create(f.parent, "first");
    const races = await Promise.allSettled([f.create(f.parent, "second"), f.create(f.parent, "third")]);
    expect(races.filter(item => item.status === "fulfilled")).toHaveLength(1);
    expect(races.find(item => item.status === "rejected")).toMatchObject({ reason: expect.objectContaining({ message: "SUBTASK_FANOUT_LIMIT" }) });
    const child = (await f.tasks.claim(f.owner, first.id, "worker"))!;
    const grand = await f.create(child, "grand"); const grandLease = (await f.tasks.claim(f.owner, grand.id, "worker"))!;
    await expect(f.create(grandLease, "too-deep")).rejects.toThrow("SUBTASK_DEPTH_LIMIT");
    const call = randomUUID(); await f.budgets.reserveForTask(f.parent, call, 10);
    await f.budgets.finish(f.owner, f.root.id, call, { status: "settled", actualTokens: 5 });
    await f.budgets.reserveForTask(grandLease, randomUUID(), 10);
    expect(await f.budgets.read(f.owner, f.root.id)).toMatchObject({ requestsUsed: 2, activeRequests: 1, tokensSpent: "5" });
    await expect(f.tasks.complete(f.parent, { status: "completed", finishReason: "stop", value: "premature", usage: [] })).rejects.toThrow("SUBTASK_CHILDREN_UNFINISHED");
  });

  it("rejects live-node saturation instead of deadlocking the waiting parent", async () => {
    const f = await fixture({ ...limits, maxLiveNodes: 2 }); await f.create(f.parent, "only-child");
    await expect(f.create(f.parent, "extra")).rejects.toThrow("SUBTASK_LIVE_LIMIT");
  });

  it("durably cancels a subtree, preserves partial work, and leaves another tree sharing the budget active", async () => {
    const f = await fixture(); const child = await f.create(f.parent, "child"); const lease = (await f.tasks.claim(f.owner, child.id, "worker"))!;
    const grand = await f.create(lease, "grand");
    const sibling = { ...f.spec, taskId: randomUUID(), inputDigest: subtaskDigest("sibling"), instruction: "sibling" };
    await f.tasks.create(f.owner, sibling, packet(sibling, f.root.id)); const siblingLease = (await f.tasks.claim(f.owner, sibling.taskId, "worker"))!;
    const ids = await f.tasks.cancelSubtree(f.owner, f.parent.id, "用户停止");
    expect(new Set(ids)).toEqual(new Set([f.parent.id, child.id, grand.id]));
    await expect(f.budgets.reserveForTask(lease, randomUUID(), 1)).rejects.toThrow("SUBTASK_INACTIVE");
    await expect(f.create(lease, "late")).rejects.toThrow("SUBTASK_INACTIVE");
    await f.budgets.reserveForTask(siblingLease, randomUUID(), 1);
    await f.tasks.preserveCancelled(lease, { status: "completed", finishReason: "stop", value: "已核对证据", usage: [] });
    expect(await f.tasks.read(f.owner, child.id)).toMatchObject({ status: "cancelled", result: { value: "已核对证据" } });
  });

  it("serializes a queued authorization behind committed cancellation using the same root lock", async () => {
    const f = await fixture(); const blocker = await f.pool.connect();
    try {
      await blocker.query("BEGIN"); await blocker.query("SELECT 1 FROM agent_root_budgets WHERE slug=$1 FOR UPDATE", [f.root.id]);
      await blocker.query("UPDATE agent_subtasks SET cancel_requested=true WHERE slug=$1", [f.parent.id]);
      const pending = f.budgets.reserveForTask(f.parent, randomUUID(), 1).then(value => ({ value }), error => ({ error }));
      await blocker.query("COMMIT");
      expect(await pending).toMatchObject({ error: expect.objectContaining({ message: expect.stringContaining("SUBTASK_INACTIVE") }) });
      expect((await f.budgets.read(f.owner, f.root.id)).requestsUsed).toBe(0);
    } finally { await blocker.query("ROLLBACK"); blocker.release(); }
  });

  it("fences orphan descendants after a parent lease expires without replaying their work", async () => {
    const f = await fixture(); const child = await f.create(f.parent, "child"); const lease = (await f.tasks.claim(f.owner, child.id, "worker"))!;
    await f.pool.query("UPDATE agent_subtasks SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE slug=$1", [f.parent.id]);
    await expect(f.budgets.reserveForTask(lease, randomUUID(), 1)).rejects.toThrow("SUBTASK_INACTIVE");
    await new AgentSubtaskStore(f.pool).reconcileExpired();
    expect((await f.tasks.read(f.owner, f.parent.id)).status).toBe("uncertain");
    expect((await f.tasks.read(f.owner, child.id)).cancelRequested).toBe(true);
    expect(await f.tasks.claim(f.owner, child.id, "restart")).toBeNull();
  });

  it("cannot recover a premature completed parent receipt after expiry cancels an uncertain child", async () => {
    const f = await fixture(); const child = await f.create(f.parent, "child"); const lease = (await f.tasks.claim(f.owner, child.id, "worker"))!;
    await f.tasks.complete(lease, { status: "uncertain", finishReason: "checkpoint_failed", value: "paid child evidence", usage: [] });
    await f.pool.query("UPDATE agent_subtasks SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE slug=$1", [f.parent.id]);
    await f.tasks.reconcileExpired();
    expect((await f.tasks.read(f.owner, child.id)).cancelRequested).toBe(true);
    await f.tasks.recover(f.owner, f.parent.id, f.parent.attempt, f.parent.spec.inputDigest,
      { status: "completed", finishReason: "stop", value: "parent output before crash", usage: [] });
    expect(await f.tasks.read(f.owner, f.parent.id)).toMatchObject({ status: "partial", result: {
      status: "partial", finishReason: "recovered_requires_child_validation", value: "parent output before crash",
    } });
  });
});
