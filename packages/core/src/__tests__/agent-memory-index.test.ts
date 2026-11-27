import { randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import type {
  MemoryIndexJobReceipt,
  MemoryIndexJobWork,
  MemoryJobLease,
  MemoryReadSnapshot,
  MemoryScope,
  SourceEvidence,
} from "@skoob/memory/contracts";

const databaseUrl = (() => {
  const raw = process.env.SKOOB_DATABASE_URL?.trim();
  if (!raw) return undefined;
  const url = new URL(raw);
  url.searchParams.delete("options");
  return url.toString();
})();
const describePg = databaseUrl ? describe : describe.skip;
const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

let pg: Pool | undefined;
let schema: string | undefined;

function pool(): Pool {
  if (!pg) throw new Error("PostgreSQL fixture is not initialized.");
  return pg;
}

function store(): AgentMemoryStore {
  return new AgentMemoryStore(pool());
}

function newScope(): MemoryScope {
  return { ownerId: randomUUID(), domain: "book", domainId: randomUUID(), branchKey: "main" };
}

async function createBook(scope: MemoryScope): Promise<void> {
  await pool().query("INSERT INTO book(slug,owner_user_id) VALUES($1,$2)", [scope.domainId, scope.ownerId]);
}

async function writeSource(scope: MemoryScope, content: string, sourceRef = "story/source.md") {
  const contentHash = hash(content);
  return store().recordSource(scope, {
    commandKey: randomUUID(), sourceRef, contentHash, contentRef: `objects/${contentHash}`,
  });
}

function grantFor(source: { sourceRef: string; revisionId: string; contentHash: string | null }): SourceEvidence {
  if (!source.contentHash) throw new Error("Fixture source must have content.");
  return { type: "source", sourceRef: source.sourceRef, revisionId: source.revisionId, contentHash: source.contentHash };
}

async function acceptMemory(scope: MemoryScope, evidence: SourceEvidence | Array<SourceEvidence | {
  type: "memory"; logicalKey: string; revisionId: string;
}>, logicalKey = "identity", content = "人物身份摘要") {
  const candidate = await store().propose(scope, {
    commandKey: randomUUID(), logicalKey, kind: "fact", content, expectedRevision: null,
    evidence: Array.isArray(evidence) ? evidence : [evidence],
    audit: { actorId: "test-host", reason: "fixture acceptance", policyVersion: "test-policy-v1" },
  });
  const accepted = await store().accept(scope, {
    commandKey: randomUUID(), revisionId: candidate.revisionId,
    audit: { actorId: "test-host", reason: "fixture acceptance", policyVersion: "test-policy-v1" },
  });
  expect(accepted.status).toBe("accepted");
  return candidate;
}

function receiptFor(lease: MemoryJobLease, work: MemoryIndexJobWork): MemoryIndexJobReceipt {
  return {
    ...(work.projection ? {
      projection: {
        digest: work.projection.digest,
        chunkIds: work.projection.chunks.map(chunk => chunk.id),
      },
    } : {}),
    invalidatedRevisionIds: work.invalidateRevisionIds,
    purged: lease.kind === "scope_purged",
  };
}

async function applyNext(worker: string) {
  const lease = await store().claimNextIndexJob(worker);
  if (!lease) throw new Error("Expected a pending index job.");
  const work = await store().prepareIndexJob(lease);
  const result = await store().finishIndexJob(lease, work, receiptFor(lease, work));
  return { lease, work, result };
}

async function freeze(scope: MemoryScope, source: SourceEvidence): Promise<MemoryReadSnapshot> {
  return store().freezeRead(scope, [source]);
}

describePg("PG persistent memory index state", () => {
  beforeAll(async () => {
    const bootstrap = new Pool({ connectionString: databaseUrl, max: 1 });
    schema = `memory_index_test_${process.pid}_${randomUUID().replaceAll("-", "")}`;
    try {
      await bootstrap.query(`CREATE SCHEMA ${schema}`);
    } finally {
      await bootstrap.end();
    }

    pg = new Pool({ connectionString: databaseUrl, max: 5, options: `-c search_path=${schema}` });
    await pool().query("CREATE TABLE book(slug TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL)");
    for (const filename of ["106_agent_memory.sql", "111_agent_memory_index_worker.sql"]) {
      await pool().query(await readFile(join(migrationsDir, filename), "utf8"));
    }
  }, 60_000);

  beforeEach(async () => {
    await pool().query(`TRUNCATE TABLE
      book, agent_memory_jobs, agent_memory_events, agent_memory_access, agent_memory_evidence,
      agent_memory_revisions, agent_memory_items, agent_memory_sources, agent_memory_source_revisions,
      agent_memory_index_projections, agent_memory_index_scopes RESTART IDENTITY CASCADE`);
  });

  afterAll(async () => {
    if (pg) await pg.end();
    if (!databaseUrl || !schema) return;
    const bootstrap = new Pool({ connectionString: databaseUrl, max: 1 });
    try {
      await bootstrap.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await bootstrap.end();
    }
  });

  it("reclaims a persisted job after restart and rejects the old lease epoch", async () => {
    const scope = newScope();
    await createBook(scope);
    await writeSource(scope, "人物原始设定");

    const beforeRestart = store();
    const oldLease = await beforeRestart.claimNextIndexJob("worker-before-restart");
    expect(oldLease).not.toBeNull();
    const oldWork = await beforeRestart.prepareIndexJob(oldLease!);
    await pool().query(
      "UPDATE agent_memory_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE slug=$1",
      [oldLease!.id],
    );

    const afterRestart = store();
    const newLease = await afterRestart.claimNextIndexJob("worker-after-restart");
    expect(newLease).toMatchObject({ id: oldLease!.id, worker: "worker-after-restart" });
    expect(newLease!.epoch).toBeGreaterThan(oldLease!.epoch);
    await expect(afterRestart.renewIndexJob(oldLease!)).rejects.toThrow("MEMORY_JOB_INACTIVE");
    await expect(afterRestart.finishIndexJob(oldLease!, oldWork, receiptFor(oldLease!, oldWork)))
      .rejects.toThrow("MEMORY_JOB_INACTIVE");

    const newWork = await afterRestart.prepareIndexJob(newLease!);
    expect(await afterRestart.finishIndexJob(newLease!, newWork, receiptFor(newLease!, newWork))).toBe("applied");
    const row = await pool().query("SELECT status,applied_lease_epoch FROM agent_memory_jobs WHERE slug=$1", [newLease!.id]);
    expect(row.rows[0]).toMatchObject({ status: "applied", applied_lease_epoch: newLease!.epoch });
  });

  it("does not publish a projection from an invalid external receipt", async () => {
    const scope = newScope();
    await createBook(scope);
    const source = await writeSource(scope, "被接受的人物身份");
    await acceptMemory(scope, grantFor(source));
    await applyNext("worker-source");

    const lease = await store().claimNextIndexJob("worker-memory");
    expect(lease?.kind).toBe("memory_accepted");
    const work = await store().prepareIndexJob(lease!);
    const validReceipt = receiptFor(lease!, work);
    await expect(store().finishIndexJob(lease!, work, {
      ...validReceipt,
      projection: { ...validReceipt.projection!, digest: hash("wrong external digest") },
    })).rejects.toThrow("MEMORY_INDEX_RECEIPT_MISMATCH");

    const before = await pool().query(
      "SELECT status,applied_lease_epoch FROM agent_memory_index_projections WHERE revision_id=$1",
      [work.projection!.revisionId],
    );
    expect(before.rows[0]).toEqual({ status: "reserved", applied_lease_epoch: null });
    expect((await store().listReadProjections(await freeze(scope, grantFor(source)))).projections).toEqual([]);

    expect(await store().finishIndexJob(lease!, work, validReceipt)).toBe("applied");
    expect((await store().listReadProjections(await freeze(scope, grantFor(source)))).projections)
      .toMatchObject([{ revisionId: work.projection!.revisionId, digest: work.projection!.digest }]);
  });

  it("marks prepared source work superseded if the source changes before the receipt arrives", async () => {
    const scope = newScope();
    await createBook(scope);
    await writeSource(scope, "旧来源");
    const lease = await store().claimNextIndexJob("worker-old-source");
    const work = await store().prepareIndexJob(lease!);

    await writeSource(scope, "新来源");
    expect(await store().finishIndexJob(lease!, work, receiptFor(lease!, work))).toBe("superseded");
    const rows = await pool().query(
      "SELECT status,applied_revision FROM agent_memory_jobs WHERE slug=$1",
      [lease!.id],
    );
    expect(rows.rows[0]).toEqual({ status: "superseded", applied_revision: null });
  });

  it("does not index an accepted revision after its own author grant is revoked", async () => {
    const scope = newScope();
    await createBook(scope);
    const source = await writeSource(scope, "人物身份");
    const memory = await acceptMemory(scope, grantFor(source));
    await applyNext("worker-source");
    const lease = await store().claimNextIndexJob("worker-memory");
    const work = await store().prepareIndexJob(lease!);

    await pool().query("DELETE FROM agent_memory_access WHERE owner_id=$1 AND revision_id=$2", [scope.ownerId, memory.revisionId]);
    expect(await store().finishIndexJob(lease!, work, receiptFor(lease!, work))).toBe("superseded");
    const job = await pool().query("SELECT status,applied_revision FROM agent_memory_jobs WHERE slug=$1", [lease!.id]);
    expect(job.rows[0]).toEqual({ status: "superseded", applied_revision: null });
    expect((await store().listReadProjections(await freeze(scope, grantFor(source)))).projections).toEqual([]);
  });

  it("does not index a derived revision after a dependency author grant is revoked", async () => {
    const scope = newScope();
    await createBook(scope);
    const source = await writeSource(scope, "人物基础事实");
    const base = await acceptMemory(scope, grantFor(source), "identity", "基础事实");
    const derived = await acceptMemory(scope, {
      type: "memory", logicalKey: "identity", revisionId: base.revisionId,
    }, "summary", "依赖基础事实的摘要");
    await applyNext("worker-source");
    await applyNext("worker-base-memory");

    const lease = await store().claimNextIndexJob("worker-derived-memory");
    expect(lease?.targetKey).toBe("summary");
    const work = await store().prepareIndexJob(lease!);
    await pool().query("DELETE FROM agent_memory_access WHERE owner_id=$1 AND revision_id=$2", [scope.ownerId, base.revisionId]);

    expect(await store().finishIndexJob(lease!, work, receiptFor(lease!, work))).toBe("superseded");
    const job = await pool().query("SELECT status,applied_revision FROM agent_memory_jobs WHERE slug=$1", [lease!.id]);
    expect(job.rows[0]).toEqual({ status: "superseded", applied_revision: null });
    expect((await store().listReadProjections(await freeze(scope, grantFor(source)))).projections).toEqual([]);
  });

  it("ranks only revisions in the frozen source scope and rejects the snapshot after source change", async () => {
    const scope = newScope();
    await createBook(scope);
    const source = await writeSource(scope, "同一来源");
    const first = await acceptMemory(scope, grantFor(source), "first", "第一条已接受事实");
    const second = await acceptMemory(scope, grantFor(source), "second", "第二条已接受事实");

    const otherScope = { ...scope, domainId: randomUUID() };
    await createBook(otherScope);
    const otherSource = await writeSource(otherScope, "另一本书的来源");
    const otherMemory = await acceptMemory(otherScope, grantFor(otherSource), "other", "其他书事实");
    const snapshot = await freeze(scope, grantFor(source));

    const ranked = await store().rankedRead(snapshot, [second.revisionId, first.revisionId]);
    expect(ranked.items.map(item => item.revisionId)).toEqual([second.revisionId, first.revisionId]);
    await expect(store().rankedRead(snapshot, [otherMemory.revisionId])).rejects.toThrow("MEMORY_READ_OUT_OF_SCOPE");

    await writeSource(scope, "来源已修改");
    await expect(store().rankedRead(snapshot, [first.revisionId])).rejects.toThrow("MEMORY_READ_SNAPSHOT_STALE");
  });

  it("stores the receipt used to mark an accepted projection indexed", async () => {
    const scope = newScope();
    await createBook(scope);
    const source = await writeSource(scope, "已经接受的记忆");
    const memory = await acceptMemory(scope, grantFor(source));
    await applyNext("worker-source");

    const lease = await store().claimNextIndexJob("worker-memory");
    const work = await store().prepareIndexJob(lease!);
    const receipt = receiptFor(lease!, work);
    expect(await store().finishIndexJob(lease!, work, receipt)).toBe("applied");

    const job = await pool().query("SELECT status,applied_lease_epoch,applied_receipt FROM agent_memory_jobs WHERE slug=$1", [lease!.id]);
    expect(job.rows[0]).toEqual({ status: "applied", applied_lease_epoch: lease!.epoch, applied_receipt: receipt });
    const projection = await pool().query(
      "SELECT status,applied_lease_epoch,chunk_ids FROM agent_memory_index_projections WHERE revision_id=$1",
      [memory.revisionId],
    );
    expect(projection.rows[0]).toMatchObject({ status: "indexed", applied_lease_epoch: lease!.epoch });
    expect(projection.rows[0].chunk_ids).toEqual(receipt.projection!.chunkIds);
    expect((await store().listReadProjections(await freeze(scope, grantFor(source)))).projections)
      .toMatchObject([{ revisionId: memory.revisionId, chunkIds: receipt.projection!.chunkIds }]);
  });

  it("queues reindexing when a frozen read detects that its projection is missing", async () => {
    const scope = newScope();
    await createBook(scope);
    const source = await writeSource(scope, "需要重建索引的记忆");
    const memory = await acceptMemory(scope, grantFor(source));
    await applyNext("worker-source");
    await applyNext("worker-memory");
    const snapshot = await freeze(scope, grantFor(source));

    await store().requestReadReindex(snapshot);
    const job = await pool().query(
      "SELECT status,applied_receipt,applied_lease_epoch FROM agent_memory_jobs WHERE owner_id=$1 AND kind='memory_accepted'",
      [scope.ownerId],
    );
    expect(job.rows[0]).toEqual({ status: "queued", applied_receipt: null, applied_lease_epoch: null });
    const projection = await pool().query(
      "SELECT status FROM agent_memory_index_projections WHERE revision_id=$1",
      [memory.revisionId],
    );
    expect(projection.rows[0]).toEqual({ status: "invalidated" });
  });

  it("retains purge outbox state and fences cleanup to the deleted book generation", async () => {
    const scope = newScope();
    await createBook(scope);
    const oldSource = await writeSource(scope, "旧书正文引用");
    const oldGrant = grantFor(oldSource);
    const oldCollection = (await store().listReadProjections(await freeze(scope, oldGrant))).collectionKey;
    const oldLease = await store().claimNextIndexJob("worker-old-generation");
    const oldWork = await store().prepareIndexJob(oldLease!);

    const db = await pool().connect();
    try {
      await db.query("BEGIN");
      await store().purgeScopeInTransaction(db, scope);
      await db.query("DELETE FROM book WHERE slug=$1 AND owner_user_id=$2", [scope.domainId, scope.ownerId]);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }

    const tombstone = await pool().query(
      "SELECT scope,collection_key,kind,target_key,target_revision,status FROM agent_memory_jobs WHERE kind='scope_purged'",
    );
    expect(tombstone.rows[0]).toMatchObject({
      scope, collection_key: oldCollection, kind: "scope_purged", target_key: "__scope__",
      target_revision: oldCollection, status: "queued",
    });
    await pool().query(await readFile(join(migrationsDir, "111_agent_memory_index_worker.sql"), "utf8"));
    expect((await pool().query("SELECT 1 FROM agent_memory_index_scopes WHERE owner_id=$1", [scope.ownerId])).rowCount).toBe(0);
    expect((await pool().query(
      "SELECT kind,scope,collection_key,target_key,target_revision,status FROM agent_memory_jobs WHERE owner_id=$1",
      [scope.ownerId],
    )).rows).toEqual([{
      kind: "scope_purged", scope, collection_key: oldCollection, target_key: "__scope__",
      target_revision: oldCollection, status: "queued",
    }]);
    await expect(store().finishIndexJob(oldLease!, oldWork, receiptFor(oldLease!, oldWork)))
      .rejects.toThrow("MEMORY_SCOPE_NOT_FOUND");

    await createBook(scope);
    await expect(store().finishIndexJob(oldLease!, oldWork, receiptFor(oldLease!, oldWork)))
      .rejects.toThrow("MEMORY_JOB_INACTIVE");
    const newSource = await writeSource(scope, "同一书 ID 的新一代来源");
    const newCollection = (await store().listReadProjections(await freeze(scope, grantFor(newSource)))).collectionKey;
    expect(newCollection).not.toBe(oldCollection);

    const purgeLease = await store().claimNextIndexJob("worker-old-cleanup");
    expect(purgeLease?.kind).toBe("scope_purged");
    const purgeWork = await store().prepareIndexJob(purgeLease!);
    expect(purgeWork.collectionKey).toBe(oldCollection);
    expect(await store().finishIndexJob(purgeLease!, purgeWork, receiptFor(purgeLease!, purgeWork))).toBe("applied");

    const currentGeneration = await pool().query(
      "SELECT collection_key FROM agent_memory_index_scopes WHERE owner_id=$1",
      [scope.ownerId],
    );
    expect(currentGeneration.rows[0].collection_key).toBe(newCollection);
    expect(await store().listSources(scope)).toMatchObject([{ revisionId: newSource.revisionId }]);
    const pendingNewJob = await pool().query(
      "SELECT status,collection_key FROM agent_memory_jobs WHERE kind='source_changed' AND target_revision=$1",
      [newSource.revisionId],
    );
    expect(pendingNewJob.rows[0]).toEqual({ status: "queued", collection_key: newCollection });
  });
});
