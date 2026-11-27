import { randomUUID, createHash } from "node:crypto";
import { Pool } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { AgentMemorySessionStore } from "../db/agent-memory-session-store.js";
import { AgentBudgetStore } from "../db/budget-store.js";
import { AgentSubtaskStore, subtaskDigest, type AgentSubtaskLease } from "../db/agent-subtask-store.js";
import { deleteBook, saveBook } from "../db/book-store.js";
import { requirePool } from "../db/pool.js";
import { __setS3ForTest } from "../db/source-store.js";
import type { ContextPacket } from "../agent/delegation/memory-contracts.js";
import type { DelegatedTaskSpec } from "../agent/delegation/contracts.js";
import { fakeS3 } from "./helpers/fake-s3.js";

const pool = requirePool();
const sessionStore = new AgentMemorySessionStore(pool);
const taskStore = new AgentSubtaskStore(pool);
const owners = new Set<string>();
const books = new Map<string, string>();

afterEach(async () => {
  for (const ownerId of owners) {
    await pool.query("DELETE FROM agent_memory_session_logicals WHERE owner_id=$1", [ownerId]);
    await pool.query(`DELETE FROM agent_subtask_events WHERE task_id IN
      (SELECT slug FROM agent_subtasks WHERE owner_id=$1)`, [ownerId]);
    await pool.query("DELETE FROM agent_subtasks WHERE owner_id=$1", [ownerId]);
    await pool.query("DELETE FROM agent_root_budgets WHERE owner_id=$1", [ownerId]);
  }
  for (const bookId of books.keys()) {
    await pool.query("DELETE FROM book_chapter WHERE book_id=$1", [bookId]);
    await pool.query("DELETE FROM book WHERE slug=$1", [bookId]);
  }
  owners.clear();
  books.clear();
});

function taskSpec(ownerId: string, modelBindingId = "selected-service/model-v1", bookId?: string): DelegatedTaskSpec {
  return {
    taskId: randomUUID(),
    parent: { kind: "general", sessionId: randomUUID(), runId: randomUUID(), stepKey: "delegate" },
    purpose: "research",
    instruction: "核对指定资料并保留出处。",
    systemPrompt: "只按宿主提供的资料作答。",
    context: {
      id: randomUUID(), ownerId, ...(bookId ? { bookId } : {}), audience: { kind: "author" }, constraints: [],
      evidence: [], allowedToolNames: ["read_evidence"],
    },
    inputDigest: "a".repeat(64), modelBindingId, outputContract: "research-v1", budgetRef: "parent-budget",
  };
}

async function makeLease(options: { ownerId?: string; modelBindingId?: string; bookId?: string } = {}): Promise<AgentSubtaskLease> {
  const ownerId = options.ownerId ?? randomUUID();
  owners.add(ownerId);
  if (options.bookId && !books.has(options.bookId)) {
    await saveBook({ id: options.bookId, title: "agent-memory-session test" }, ownerId);
    books.set(options.bookId, ownerId);
  }
  const spec = taskSpec(ownerId, options.modelBindingId, options.bookId);
  const root = await new AgentBudgetStore(pool).ensure(ownerId, spec.taskId,
    { maxRequests: 8, maxTokens: 1000, maxConcurrent: 2, maxRuntimeMs: 60000 });
  const packetBody = {
    schemaVersion: 1 as const,
    taskId: spec.taskId,
    rootTaskKey: randomUUID(),
    scopeGrantId: `scope-${subtaskDigest({ taskId: spec.taskId, scope: spec.context, modelBindingId: spec.modelBindingId })}`,
    budgetGrantId: root.id,
    inputDigest: spec.inputDigest,
    modelBindingId: spec.modelBindingId,
    scope: spec.context,
    rules: spec.systemPrompt,
    objective: spec.instruction,
    outputContract: spec.outputContract,
    protectedInput: { content: "只用于测试的宿主输入", digest: subtaskDigest("只用于测试的宿主输入") },
  };
  const packet: ContextPacket = { ...packetBody, packetDigest: subtaskDigest(packetBody) };
  await taskStore.create(ownerId, spec, packet);
  const lease = await taskStore.claim(ownerId, spec.taskId, `worker-${randomUUID()}`);
  if (!lease) throw new Error("test task was not claimable");
  return lease;
}

function serializedSession(id: string): string {
  return `${JSON.stringify({ type: "session", version: 1, id })}\n${JSON.stringify({ type: "message", id: "leaf-文", parentId: null, message: { role: "assistant", content: "已核对：山路在雨后变滑。" } })}\n`;
}

async function writeSession(lease: AgentSubtaskLease, binding: Awaited<ReturnType<typeof sessionStore.tryBind>>, content = serializedSession(lease.id)) {
  if (!binding) throw new Error("test binding was not acquired");
  await sessionStore.withStorage(lease, binding, async db => {
    await db.query(`INSERT INTO omp_session_files(path,content,mtime_ms,title,title_source,title_updated_at)
      VALUES($1,$2,$3,$4,$5,$6)`, [binding.path, content, Date.now(), "原生标题", "user", "2026-09-27T00:00:00.000Z"]);
  });
  return content;
}

async function completeAndConsume(lease: AgentSubtaskLease, binding: NonNullable<Awaited<ReturnType<typeof sessionStore.tryBind>>>) {
  await sessionStore.release(lease, binding);
  await taskStore.complete(lease, { status: "completed", finishReason: "stop", value: "核对完成", usage: [] });
  await taskStore.consumed(lease.ownerId, lease.id, lease.spec.inputDigest, `test-consumer:${lease.id}`);
}

async function retainedWorkingRows(lease: AgentSubtaskLease, binding: NonNullable<Awaited<ReturnType<typeof sessionStore.tryBind>>>) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT set_config('skoob.owner_id',$1,true),set_config('skoob.binding_id',$2,true),set_config('skoob.epoch',$3,true),set_config('skoob.primary_path',$4,true),set_config('skoob.backup_path',$5,true)",
      [lease.ownerId, binding.id, String(binding.epoch), binding.path, `${binding.path}.bak`]);
    await db.query("SET LOCAL ROLE skoob_omp_session_storage");
    return (await db.query("SELECT content FROM omp_session_files WHERE binding_id=$1", [binding.id])).rows;
  } finally { await db.query("ROLLBACK"); db.release(); }
}

describe("AgentMemorySessionStore on PostgreSQL", () => {
  it("reclaims only sealed identical working copies on release and keeps checkpoints readable", async () => {
    const lease = await makeLease();
    const binding = (await sessionStore.tryBind(lease, "reclaim-sealed"))!;
    const content = await writeSession(lease, binding);
    const checkpoint = await sessionStore.checkpoint(lease, binding, () => ({ leafId: "leaf-文", nativeSessionId: "reclaim" }));
    await sessionStore.release(lease, binding);
    expect(await retainedWorkingRows(lease, binding)).toHaveLength(0);
    expect((await sessionStore.readCheckpoint(lease.ownerId, checkpoint.reference)).content).toBe(content);
    await sessionStore.release(lease, binding);
    expect((await sessionStore.readCheckpoint(lease.ownerId, checkpoint.reference)).content).toBe(content);
  });

  it("keeps unsealed and changed working tails when a binding is released", async () => {
    const lease = await makeLease();
    const binding = (await sessionStore.tryBind(lease, "retain-unsealed"))!;
    await writeSession(lease, binding);
    await sessionStore.release(lease, binding);
    expect(await retainedWorkingRows(lease, binding)).toHaveLength(1);
    const changedLease = await makeLease();
    const changedBinding = (await sessionStore.tryBind(changedLease, "retain-changed"))!;
    await writeSession(changedLease, changedBinding);
    await sessionStore.checkpoint(changedLease, changedBinding, () => ({ leafId: "leaf-文", nativeSessionId: "changed" }));
    await sessionStore.withStorage(changedLease, changedBinding, async db => {
      await db.query("UPDATE omp_session_files SET content=content || $2 WHERE path=$1", [changedBinding.path, "new tail"]);
    });
    await sessionStore.release(changedLease, changedBinding);
    expect((await retainedWorkingRows(changedLease, changedBinding))[0].content).toContain("new tail");
  });

  it("scopes native loadIndex and rejects reads/writes outside the registered paths", async () => {
    const first = await makeLease();
    const second = await makeLease();
    const firstBinding = await sessionStore.tryBind(first, "general-session-shared");
    const secondBinding = await sessionStore.tryBind(second, "general-session-shared");
    expect(firstBinding).toBeTruthy();
    expect(secondBinding).toBeTruthy();
    const firstContent = await writeSession(first, firstBinding);
    await writeSession(second, secondBinding);

    await sessionStore.withStorage(first, firstBinding!, async db => {
      const index = await db.query<{ path: string; byte_len: number }>(`SELECT path,octet_length(content) AS byte_len FROM omp_session_files`);
      expect(index.rows).toEqual([{ path: firstBinding!.path, byte_len: Buffer.byteLength(firstContent) }]);
      const hidden = await db.query("SELECT content FROM omp_session_files WHERE path=$1", [secondBinding!.path]);
      expect(hidden.rows).toHaveLength(0);
    });

    await expect(sessionStore.withStorage(second, secondBinding!, async db => {
      await db.query("UPDATE omp_session_files SET path=$1 WHERE path=$2", ["/outside/registered.jsonl", secondBinding!.path]);
    })).rejects.toThrow(/row-level security/i);
  });

  it("serializes concurrent writers and returns the same binding for an idempotent retry", async () => {
    const first = await makeLease();
    const second = await makeLease({ ownerId: first.ownerId });
    const results = await Promise.all([
      sessionStore.tryBind(first, "same-logical-session"),
      sessionStore.tryBind(second, "same-logical-session"),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter(value => value === null)).toHaveLength(1);
    const winner = results[0] ?? results[1]!;
    const winnerLease = results[0] ? first : second;
    const retry = await sessionStore.tryBind(winnerLease, "same-logical-session");
    expect(retry).toMatchObject({ id: winner!.id, epoch: winner!.epoch, path: winner!.path });

    await sessionStore.release(winnerLease, winner!);
    const loserLease = winnerLease === first ? second : first;
    const next = await sessionStore.tryBind(loserLease, "same-logical-session");
    expect(next?.epoch).toBe(winner!.epoch + 1);
  });

  it("seeds the next task only from a consumed checkpoint and preserves the exact native file and title slot", async () => {
    const bookId = randomUUID();
    const first = await makeLease({ bookId });
    const firstBinding = await sessionStore.tryBind(first, "book-chat-session");
    const content = await writeSession(first, firstBinding);
    const saved = await sessionStore.checkpoint(first, firstBinding!, () => ({ leafId: "leaf-文", nativeSessionId: "native-session-1" }));
    expect(saved.reference).toMatch(/^omp-pg:/u);
    await completeAndConsume(first, firstBinding!);

    const nextTask = await makeLease({ ownerId: first.ownerId, bookId });
    const next = await sessionStore.tryBind(nextTask, "book-chat-session");
    expect(next?.restoredCheckpoint).toBe(saved.reference);
    await sessionStore.withStorage(nextTask, next!, async db => {
      const row = await db.query<{ content: string; title: string | null; title_source: string | null; title_updated_at: string | null }>(
        "SELECT content,title,title_source,title_updated_at FROM omp_session_files WHERE path=$1", [next!.path]);
      expect(row.rows[0]).toEqual({ content, title: "原生标题", title_source: "user", title_updated_at: "2026-09-27T00:00:00.000Z" });
    });

    const recovered = await sessionStore.readCheckpoint(first.ownerId, saved.reference);
    expect(recovered).toMatchObject({
      content, nativeSessionId: "native-session-1", leafId: "leaf-文", taskId: first.id,
      attempt: first.attempt, inputDigest: first.spec.inputDigest, packetDigest: first.contextPacket!.packetDigest,
      modelBindingId: first.spec.modelBindingId, title: "原生标题", titleSource: "user",
    });
    await expect(sessionStore.readCheckpoint(randomUUID(), saved.reference)).rejects.toThrow("SESSION_CHECKPOINT_NOT_FOUND");
  });

  it("does not seed a confirmed but unconsumed task checkpoint", async () => {
    const first = await makeLease();
    const firstBinding = await sessionStore.tryBind(first, "unconsumed-session");
    await writeSession(first, firstBinding);
    await sessionStore.checkpoint(first, firstBinding!, () => ({ leafId: "leaf-1", nativeSessionId: "native-session-2" }));
    await sessionStore.release(first, firstBinding!);
    await taskStore.complete(first, { status: "completed", finishReason: "stop", value: "待父流程采纳", usage: [] });

    const nextTask = await makeLease({ ownerId: first.ownerId });
    const next = await sessionStore.tryBind(nextTask, "unconsumed-session");
    expect(next?.restoredCheckpoint).toBeUndefined();
    await sessionStore.withStorage(nextTask, next!, async db => {
      const row = await db.query("SELECT path FROM omp_session_files");
      expect(row.rows).toHaveLength(0);
    });
  });

  it("keeps concurrent sibling checkpoints separate and restores the latest only after both are consumed", async () => {
    const first = await makeLease();
    const firstBinding = await sessionStore.tryBind(first, "sibling-session");
    const firstContent = await writeSession(first, firstBinding, serializedSession("sibling-a"));
    const firstCheckpoint = await sessionStore.checkpoint(first, firstBinding!,
      () => ({ leafId: "leaf-a", nativeSessionId: "native-sibling-a" }));
    await sessionStore.release(first, firstBinding!);
    await taskStore.complete(first, { status: "completed", finishReason: "stop", value: "第一条分支", usage: [] });

    const sibling = await makeLease({ ownerId: first.ownerId });
    const siblingBinding = await sessionStore.tryBind(sibling, "sibling-session");
    expect(siblingBinding?.restoredCheckpoint).toBeUndefined();
    const siblingContent = await writeSession(sibling, siblingBinding, serializedSession("sibling-b"));
    const siblingCheckpoint = await sessionStore.checkpoint(sibling, siblingBinding!,
      () => ({ leafId: "leaf-b", nativeSessionId: "native-sibling-b" }));
    await completeAndConsume(sibling, siblingBinding!);
    await taskStore.consumed(first.ownerId, first.id, first.spec.inputDigest, `test-consumer:${first.id}`);

    const nextTask = await makeLease({ ownerId: first.ownerId });
    const next = await sessionStore.tryBind(nextTask, "sibling-session");
    expect(next?.restoredCheckpoint).toBe(siblingCheckpoint.reference);
    await sessionStore.withStorage(nextTask, next!, async db => {
      const row = await db.query<{ content: string }>("SELECT content FROM omp_session_files WHERE path=$1", [next!.path]);
      expect(row.rows[0]?.content).toBe(siblingContent);
    });

    expect((await sessionStore.readCheckpoint(first.ownerId, firstCheckpoint.reference)).content).toBe(firstContent);
    expect((await sessionStore.readCheckpoint(first.ownerId, siblingCheckpoint.reference)).content).toBe(siblingContent);
  });

  it("rolls back failed native operations, withholds invalid checkpoints, and checkpoints idempotently", async () => {
    const lease = await makeLease();
    const binding = await sessionStore.tryBind(lease, "failure-session");
    const content = serializedSession(lease.id);
    await expect(sessionStore.withStorage(lease, binding!, async db => {
      await db.query("INSERT INTO omp_session_files(path,content,mtime_ms) VALUES($1,$2,$3)", [binding!.path, content, Date.now()]);
      throw new Error("broker flush failed");
    })).rejects.toThrow("broker flush failed");
    await sessionStore.withStorage(lease, binding!, async db => {
      expect((await db.query("SELECT path FROM omp_session_files")).rows).toHaveLength(0);
    });
    await expect(sessionStore.checkpoint(lease, binding!, () => ({ leafId: "leaf-1", nativeSessionId: "native-session" })))
      .rejects.toThrow("SESSION_CHECKPOINT_MISSING");

    await writeSession(lease, binding, content);
    await expect(sessionStore.checkpoint(lease, binding!, () => { throw new Error("invalid native tree"); }))
      .rejects.toThrow("invalid native tree");
    const invalid = await pool.query("SELECT count(*)::int AS count FROM agent_memory_session_checkpoints WHERE binding_id=$1", [binding!.id]);
    expect(invalid.rows[0].count).toBe(0);

    const validate = () => ({ leafId: "leaf-1", nativeSessionId: "native-session" });
    const first = await sessionStore.checkpoint(lease, binding!, validate);
    const repeated = await sessionStore.checkpoint(lease, binding!, () => { throw new Error("idempotent retry must not revalidate"); });
    expect(repeated).toEqual(first);
    expect(first.contentHash).toBe(createHash("sha256").update(content).digest("hex"));
    await expect(pool.query("UPDATE agent_memory_session_checkpoints SET content='tampered' WHERE reference=$1", [first.reference]))
      .rejects.toThrow("SESSION_CHECKPOINT_IMMUTABLE");
    await sessionStore.withStorage(lease, binding!, async db => {
      await db.query("UPDATE omp_session_files SET content=$1 WHERE path=$2", [content + "{}\n", binding!.path]);
    });
    await expect(sessionStore.checkpoint(lease, binding!, validate)).rejects.toThrow("SESSION_CHECKPOINT_IMMUTABLE_CONFLICT");
  });

  it("fences stale epochs and rejects a lease that expires while waiting for its row lock", async () => {
    const staleLease = await makeLease();
    const staleBinding = await sessionStore.tryBind(staleLease, "stale-session");
    await pool.query(`UPDATE agent_subtasks SET lease_epoch=lease_epoch+1,lease_owner='replacement-worker',
      lease_expires_at=clock_timestamp()+interval '1 minute' WHERE slug=$1`, [staleLease.id]);
    await expect(sessionStore.withStorage(staleLease, staleBinding!, async () => undefined)).rejects.toThrow("SESSION_BINDING_INACTIVE");

    const waitingLease = await makeLease();
    const lock = await pool.connect();
    try {
      await lock.query("BEGIN");
      await lock.query(`UPDATE agent_subtasks SET lease_expires_at=clock_timestamp()+interval '100 milliseconds' WHERE slug=$1`, [waitingLease.id]);
      const pendingBind = sessionStore.tryBind(waitingLease, "expires-during-lockwait");
      await new Promise(resolve => setTimeout(resolve, 180));
      await lock.query("COMMIT");
      await expect(pendingBind).rejects.toThrow("SESSION_BINDING_INACTIVE");
    } finally {
      await lock.query("ROLLBACK").catch(() => undefined);
      lock.release();
    }
  });

  it("rejects an inconsistent book scope for a reused logical session", async () => {
    const first = await makeLease({ bookId: randomUUID() });
    const firstBinding = await sessionStore.tryBind(first, "book-scope-check");
    await sessionStore.release(first, firstBinding!);
    const otherBook = await makeLease({ ownerId: first.ownerId, bookId: randomUUID() });
    await expect(sessionStore.tryBind(otherBook, "book-scope-check")).rejects.toThrow("SESSION_BOOK_SCOPE_CONFLICT");
  });

  it("serializes book deletion with session binding and cascades only that book's native state", async () => {
    const ownerId = randomUUID();
    const deletedBookId = randomUUID();
    const survivingBookId = randomUUID();
    const deletedLease = await makeLease({ ownerId, bookId: deletedBookId });
    const survivingLease = await makeLease({ ownerId, bookId: survivingBookId });
    const lateLease = await makeLease({ ownerId, bookId: deletedBookId });
    const deletedBinding = await sessionStore.tryBind(deletedLease, `book-session:${deletedBookId}`);
    const survivingBinding = await sessionStore.tryBind(survivingLease, `book-session:${survivingBookId}`);
    await writeSession(deletedLease, deletedBinding);
    await writeSession(survivingLease, survivingBinding);
    const deletedCheckpoint = await sessionStore.checkpoint(deletedLease, deletedBinding!,
      () => ({ leafId: "deleted-leaf", nativeSessionId: "deleted-native-session" }));
    const survivingCheckpoint = await sessionStore.checkpoint(survivingLease, survivingBinding!,
      () => ({ leafId: "surviving-leaf", nativeSessionId: "surviving-native-session" }));

    const applicationName = `session-book-delete-${randomUUID()}`;
    const racePool = new Pool({ connectionString: process.env.SKOOB_DATABASE_URL, max: 1, application_name: applicationName });
    const raceStore = new AgentMemorySessionStore(racePool);
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>(resolve => { releaseDelete = resolve; });
    let signalLocked!: () => void;
    const deleteLocked = new Promise<void>(resolve => { signalLocked = resolve; });
    let deletion: Promise<void> | undefined;
    __setS3ForTest(fakeS3() as never);
    try {
      deletion = deleteBook(deletedBookId, async () => {
        signalLocked();
        await deleteGate;
      });
      await deleteLocked;
      const lateBind = raceStore.tryBind(lateLease, `late-book-session:${deletedBookId}`).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      );
      await waitForBookRowLockWait(pool, applicationName);
      releaseDelete();
      await deletion;
      const lateResult = await lateBind;
      expect(lateResult.ok).toBe(false);
      if (!lateResult.ok) expect(lateResult.error).toMatchObject({ message: "SESSION_BOOK_SCOPE_NOT_FOUND" });

      const deletedLogical = await pool.query("SELECT 1 FROM agent_memory_session_logicals WHERE owner_id=$1 AND book_id=$2", [ownerId, deletedBookId]);
      const deletedBindingRow = await pool.query("SELECT 1 FROM agent_memory_session_bindings WHERE id=$1", [deletedBinding!.id]);
      const deletedCheckpointRow = await pool.query("SELECT 1 FROM agent_memory_session_checkpoints WHERE reference=$1", [deletedCheckpoint.reference]);
      const deletedFileRow = await pool.query("SELECT 1 FROM omp_session_files WHERE path=$1", [deletedBinding!.path]);
      expect(deletedLogical.rows).toHaveLength(0);
      expect(deletedBindingRow.rows).toHaveLength(0);
      expect(deletedCheckpointRow.rows).toHaveLength(0);
      expect(deletedFileRow.rows).toHaveLength(0);
      expect((await pool.query("SELECT owner_user_id FROM book WHERE slug=$1", [deletedBookId])).rows).toHaveLength(0);

      expect((await pool.query("SELECT owner_user_id FROM book WHERE slug=$1", [survivingBookId])).rows[0].owner_user_id).toBe(ownerId);
      expect((await pool.query("SELECT 1 FROM agent_memory_session_bindings WHERE id=$1", [survivingBinding!.id])).rows).toHaveLength(1);
      expect((await pool.query("SELECT 1 FROM agent_memory_session_checkpoints WHERE reference=$1", [survivingCheckpoint.reference])).rows).toHaveLength(1);
      await sessionStore.withStorage(survivingLease, survivingBinding!, async db => {
        expect((await db.query("SELECT path FROM omp_session_files WHERE path=$1", [survivingBinding!.path])).rows).toHaveLength(1);
      });

      const foreignOwnerLease = await makeLease({ ownerId: randomUUID(), bookId: survivingBookId });
      await expect(sessionStore.tryBind(foreignOwnerLease, `foreign-book-session:${survivingBookId}`))
        .rejects.toThrow("SESSION_BOOK_SCOPE_NOT_FOUND");
    } finally {
      releaseDelete();
      await deletion?.catch(() => undefined);
      __setS3ForTest(null);
      await racePool.end();
    }
  });
});

async function waitForBookRowLockWait(observerPool: typeof pool, applicationName: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const waiting = await observerPool.query(`SELECT pid FROM pg_stat_activity
      WHERE application_name=$1 AND wait_event_type='Lock'
        AND query LIKE '%SELECT owner_user_id FROM book WHERE slug=$1 FOR UPDATE%'`, [applicationName]);
    if (waiting.rows.length) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("tryBind did not wait on the deleting book row lock");
}
