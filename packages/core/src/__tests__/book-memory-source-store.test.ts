import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import { deleteBook, readBook, saveBook } from "../db/book-store.js";
import {
  BookMemorySourceStore,
  assertBookMemorySourcePath,
  bookMemoryContentPathForHash,
  bookMemorySourceRefForPath,
  isBookMemoryInternalPath,
} from "../db/book-memory-source-store.js";
import { __setS3ForTest } from "../db/source-store.js";
import { requirePool, closePool } from "../db/pool.js";
import type { MemoryScope } from "@skoob/memory/contracts";

afterAll(closePool);

const scope = (ownerId = randomUUID(), domainId = randomUUID()): MemoryScope => ({
  ownerId,
  domain: "book",
  domainId,
  branchKey: "main",
});

async function seedBook(s: MemoryScope): Promise<void> {
  await saveBook({ id: s.domainId, title: "记忆来源测试书" }, s.ownerId);
}

async function waitForBookDeleteLock(blockerApplicationName: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const waiting = await requirePool().query<{ waiting: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_stat_activity AS blocked
         WHERE blocked.wait_event_type = 'Lock'
           AND blocked.query LIKE 'SELECT owner_user_id FROM book WHERE slug=$1 FOR UPDATE%'
           AND EXISTS (
             SELECT 1 FROM pg_stat_activity AS blocker
             WHERE blocker.pid = ANY(pg_blocking_pids(blocked.pid))
               AND blocker.application_name = $1
           )
       ) AS waiting`,
      [blockerApplicationName],
    );
    if (waiting.rows[0]?.waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("BOOK_DELETE_LOCK_WAIT_TIMEOUT");
}

function createHarness() {
  const objects = new Map<string, Uint8Array>();
  const memory = new BookMemorySourceStore(new AgentMemoryStore(requirePool()));
  return {
    objects,
    memory,
    writeObject: async (path: string, bytes: Uint8Array) => { objects.set(path, new Uint8Array(bytes)); },
    readObject: async (path: string) => objects.get(path) ?? null,
  };
}

describe("BookMemorySourceStore", () => {
  it("writes immutable content before recording its PG source pointer and deduplicates identical heads", async () => {
    const s = scope();
    await seedBook(s);
    const h = createHarness();
    const bytes = new TextEncoder().encode("第一章：旧城\n");
    const first = await h.memory.put(s, "chapters/0001.md", bytes, h.writeObject);
    const second = await h.memory.put(s, "chapters/0001.md", bytes, h.writeObject);

    expect(first.revisionId).toBe(second.revisionId);
    expect(first.contentHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(first.contentRef).toBe(bookMemoryContentPathForHash(first.contentHash!));
    expect(h.objects.get(first.contentRef!)).toEqual(bytes);
    const jobs = await requirePool().query(
      "SELECT count(*)::int AS count FROM agent_memory_jobs WHERE owner_id=$1 AND target_key=$2 AND kind='source_changed'",
      [s.ownerId, bookMemorySourceRefForPath("chapters/0001.md")],
    );
    expect(jobs.rows[0].count).toBe(1);
  });

  it("keeps prior object versions and reads only the latest manifest pointer", async () => {
    const s = scope();
    await seedBook(s);
    const h = createHarness();
    const oldBytes = new TextEncoder().encode("第一版");
    const newBytes = new TextEncoder().encode("第二版");
    const old = await h.memory.put(s, "story/outline.md", oldBytes, h.writeObject);
    const current = await h.memory.put(s, "story/outline.md", newBytes, h.writeObject);

    expect(old.contentRef).not.toBe(current.contentRef);
    expect(h.objects.has(old.contentRef!)).toBe(true);
    expect(await h.memory.read(s, "story/outline.md", h.readObject)).toMatchObject({
      source: current,
      content: newBytes,
    });
  });

  it("returns a tombstone for a deleted source and never reads its prior object", async () => {
    const s = scope();
    await seedBook(s);
    const h = createHarness();
    const prior = await h.memory.put(s, "story/characters/lin.md", new TextEncoder().encode("人物卡"), h.writeObject);
    const deleted = await h.memory.delete(s, "story/characters/lin.md");

    expect(deleted.deleted).toBe(true);
    expect(deleted.contentHash).toBeNull();
    expect(deleted.contentRef).toBeNull();
    expect(h.objects.has(prior.contentRef!)).toBe(true);
    await expect(h.memory.read(s, "story/characters/lin.md", h.readObject)).resolves.toMatchObject({
      source: deleted,
      content: null,
    });
    await expect(h.memory.list(s)).resolves.toEqual([deleted]);
  });

  it("fails closed when a recorded object is missing or its bytes no longer match the manifest", async () => {
    const s = scope();
    await seedBook(s);
    const h = createHarness();
    const saved = await h.memory.put(s, "chapters/0002.md", new TextEncoder().encode("正文"), h.writeObject);
    h.objects.set(saved.contentRef!, new TextEncoder().encode("被篡改"));

    await expect(h.memory.read(s, "chapters/0002.md", h.readObject)).rejects.toThrow("BOOK_MEMORY_SOURCE_HASH_MISMATCH");
    h.objects.delete(saved.contentRef!);
    await expect(h.memory.read(s, "chapters/0002.md", h.readObject)).rejects.toThrow("BOOK_MEMORY_SOURCE_CONTENT_UNAVAILABLE");
  });

  it("isolates identical logical paths by owner and rejects reserved/internal paths", async () => {
    const domainId = randomUUID();
    const firstScope = scope(randomUUID(), domainId);
    const secondScope = scope(randomUUID(), domainId);
    await seedBook(firstScope);
    const h = createHarness();
    const bytes = new TextEncoder().encode("只属于这本书");
    const first = await h.memory.put(firstScope, "story/private.md", bytes, h.writeObject);

    expect(await h.memory.read(secondScope, "story/private.md", h.readObject)).toBeNull();
    expect(bookMemorySourceRefForPath("story/private.md")).toBe("book-file:story/private.md");
    expect(isBookMemoryInternalPath(first.contentRef!)).toBe(true);
    expect(() => assertBookMemorySourcePath(first.contentRef!)).toThrow("BOOK_MEMORY_INTERNAL_PATH");
    expect(() => assertBookMemorySourcePath("../other-book/file.md")).toThrow();
  });

  it("rejects missing or wrongly owned books before uploading source objects", async () => {
    const s = scope();
    await seedBook(s);
    const h = createHarness();
    const writeObject = vi.fn(h.writeObject);
    const bytes = new TextEncoder().encode("正文");

    await expect(h.memory.put({ ...s, ownerId: randomUUID() }, "story/outline.md", bytes, writeObject))
      .rejects.toThrow("MEMORY_SCOPE_NOT_FOUND");
    await expect(h.memory.put(scope(), "story/outline.md", bytes, writeObject))
      .rejects.toThrow("MEMORY_SCOPE_NOT_FOUND");
    await deleteBook(s.domainId);
    await expect(h.memory.put(s, "story/outline.md", bytes, writeObject))
      .rejects.toThrow("MEMORY_SCOPE_NOT_FOUND");

    expect(writeObject).not.toHaveBeenCalled();
  });

  it("requires a book scope for source writes and deletes", async () => {
    const s = scope();
    await seedBook(s);
    const h = createHarness();
    for (const domain of ["user", "task"] as const) {
      const invalidScope: MemoryScope = { ...s, domain };
      await expect(h.memory.put(invalidScope, "story/outline.md", new Uint8Array(), h.writeObject))
        .rejects.toThrow("BOOK_MEMORY_SCOPE_REQUIRED");
      await expect(h.memory.delete(invalidScope, "story/outline.md"))
        .rejects.toThrow("BOOK_MEMORY_SCOPE_REQUIRED");
    }
    expect(h.objects.size).toBe(0);
  });

  it("holds the book lock through caller commit while delete waits and purges the committed source", async () => {
    const s = scope();
    await seedBook(s);
    const h = createHarness();
    const fakeObjects = new Map<string, Uint8Array>();
    const fakeS3 = {
      send: vi.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        if (command.constructor.name === "ListObjectsV2Command") {
          const prefix = String(command.input.Prefix ?? "");
          return {
            Contents: [...fakeObjects.keys()].filter((key) => key.startsWith(prefix)).map((Key) => ({ Key })),
            IsTruncated: false,
          };
        }
        if (command.constructor.name === "DeleteObjectsCommand") {
          const deletion = command.input.Delete as { Objects: Array<{ Key: string }> };
          for (const object of deletion.Objects) fakeObjects.delete(object.Key);
        }
        return {};
      }),
    };
    __setS3ForTest(fakeS3 as never);
    const uploadDb = await requirePool().connect();
    const blockerApplicationName = `book-source-upload-${randomUUID()}`;
    let signalUploadStarted!: () => void;
    const uploadStarted = new Promise<void>((resolve) => { signalUploadStarted = resolve; });
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => { releaseUpload = resolve; });
    let signalDeleteHook!: () => void;
    const deleteHookReached = new Promise<void>((resolve) => { signalDeleteHook = resolve; });
    let releaseDeleteHook!: () => void;
    const deleteHookGate = new Promise<void>((resolve) => { releaseDeleteHook = resolve; });
    let deletePromise: Promise<void> | undefined;
    let putPromise: Promise<Awaited<ReturnType<BookMemorySourceStore["putInTransaction"]>>> | undefined;
    let uploadClientReleased = false;
    let purgedCounts: {
      sources: number; sourceRevisions: number; memoryItems: number; memoryRevisions: number;
      evidence: number; access: number; originalJobs: number; events: number; projections: number; indexScopes: number;
    } | null = null;
    let purgedJobs: Array<{
      kind: string; scope: MemoryScope; collection_key: string; target_key: string; target_revision: string; status: string;
    }> | null = null;
    let purgedCollectionKey: string | null = null;

    await uploadDb.query("SELECT set_config('application_name', $1, false)", [blockerApplicationName]);
    await uploadDb.query("BEGIN");
    try {
      putPromise = h.memory.putInTransaction(
        uploadDb,
        s,
        "story/outline.md",
        new TextEncoder().encode("正文"),
        async (path, bytes) => {
          signalUploadStarted();
          await uploadGate;
          fakeObjects.set(`books/${s.domainId}/${path}`, new Uint8Array(bytes));
        },
      );
      await uploadStarted;
      deletePromise = deleteBook(s.domainId, async (db) => {
        const result = await db.query<{
          sources: number; sourceRevisions: number; memoryItems: number; memoryRevisions: number;
          evidence: number; access: number; originalJobs: number; events: number; projections: number; indexScopes: number;
        }>(
          `SELECT
             (SELECT count(*)::int FROM agent_memory_sources WHERE owner_id=$1) AS sources,
             (SELECT count(*)::int FROM agent_memory_source_revisions WHERE owner_id=$1) AS "sourceRevisions",
             (SELECT count(*)::int FROM agent_memory_items WHERE owner_id=$1) AS "memoryItems",
             (SELECT count(*)::int FROM agent_memory_revisions WHERE owner_id=$1) AS "memoryRevisions",
             (SELECT count(*)::int FROM agent_memory_evidence WHERE owner_id=$1) AS evidence,
             (SELECT count(*)::int FROM agent_memory_access WHERE owner_id=$1) AS access,
             (SELECT count(*)::int FROM agent_memory_jobs WHERE owner_id=$1
               AND kind IN ('source_changed','memory_accepted')) AS "originalJobs",
             (SELECT count(*)::int FROM agent_memory_events WHERE owner_id=$1) AS events,
             (SELECT count(*)::int FROM agent_memory_index_projections WHERE owner_id=$1) AS projections,
             (SELECT count(*)::int FROM agent_memory_index_scopes WHERE owner_id=$1) AS "indexScopes"`,
          [s.ownerId],
        );
        purgedCounts = result.rows[0] ?? null;
        const jobs = await db.query<NonNullable<typeof purgedJobs>[number]>(
          `SELECT kind,scope,collection_key,target_key,target_revision,status
             FROM agent_memory_jobs WHERE owner_id=$1 ORDER BY kind`,
          [s.ownerId],
        );
        purgedJobs = jobs.rows;
        signalDeleteHook();
        await deleteHookGate;
      });

      await waitForBookDeleteLock(blockerApplicationName);
      expect(await readBook(s.domainId)).not.toBeNull();

      releaseUpload();
      const saved = await putPromise;
      const objectKey = `books/${s.domainId}/${saved.contentRef!}`;
      expect(fakeObjects.get(objectKey)).toEqual(new TextEncoder().encode("正文"));
      const generation = await uploadDb.query<{ collection_key: string }>(
        "SELECT collection_key FROM agent_memory_index_scopes WHERE owner_id=$1",
        [s.ownerId],
      );
      purgedCollectionKey = generation.rows[0]?.collection_key ?? null;
      expect(purgedCollectionKey).toBeTruthy();
      await waitForBookDeleteLock(blockerApplicationName);
      expect(await readBook(s.domainId)).not.toBeNull();

      await uploadDb.query("COMMIT");
      uploadDb.release();
      uploadClientReleased = true;

      await deleteHookReached;
      expect(purgedCounts).toEqual({
        sources: 0, sourceRevisions: 0, memoryItems: 0, memoryRevisions: 0,
        evidence: 0, access: 0, originalJobs: 0, events: 0, projections: 0, indexScopes: 0,
      });
      expect(purgedJobs).toEqual([{
        kind: "scope_purged", scope: s, collection_key: purgedCollectionKey,
        target_key: "__scope__", target_revision: purgedCollectionKey, status: "queued",
      }]);
      expect(await readBook(s.domainId)).not.toBeNull();

      releaseDeleteHook();
      await deletePromise;
      expect(await readBook(s.domainId)).toBeNull();
      expect(fakeObjects.has(objectKey)).toBe(false);
    } finally {
      releaseUpload();
      releaseDeleteHook();
      if (!uploadClientReleased) {
        await uploadDb.query("ROLLBACK").catch(() => undefined);
        uploadDb.release();
      }
      await putPromise?.catch(() => undefined);
      await deletePromise?.catch(() => undefined);
      __setS3ForTest(null);
    }
  });
});
