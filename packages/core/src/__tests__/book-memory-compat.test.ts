import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, expect, it, vi } from "vitest";
import { __setPoolForTest, closePool, requirePool } from "../db/pool.js";
import { __setS3ForTest } from "../db/source-store.js";
import { saveBook, putBookFile, replaceChapters, deleteBook, deleteBookFile } from "../db/book-store.js";
import { fakeS3 } from "./helpers/fake-s3.js";

afterAll(closePool);

it("completes source and chapter writes with a single available PG connection", async () => {
  const original = requirePool();
  const single = new Pool({ connectionString: process.env.SKOOB_DATABASE_URL, max: 1, connectionTimeoutMillis: 300 });
  __setPoolForTest(single);
  __setS3ForTest(fakeS3() as never);
  try {
    const bookId = randomUUID();
    await saveBook({ id: bookId, title: "单连接事务" }, randomUUID());
    await putBookFile(bookId, "story/world.md", "世界观", { memorySources: true });
    await replaceChapters(bookId, []);
    await putBookFile(bookId, ".runtime/creation-preview.json", "{}");
    await deleteBookFile(bookId, ".runtime/creation-preview.json");
    expect(single.totalCount).toBe(1);
  } finally {
    __setPoolForTest(original);
    __setS3ForTest(null);
    await single.end();
  }
});

it("rejects a persistent write queued behind deletion while preserving no-row staging", async () => {
  const original = requirePool();
  const applicationName = `book-delete-race-${randomUUID()}`;
  const pool = new Pool({
    connectionString: process.env.SKOOB_DATABASE_URL,
    max: 3,
    application_name: applicationName,
  });
  const s3 = fakeS3();
  __setPoolForTest(pool);
  __setS3ForTest(s3 as never);

  let releaseDelete!: () => void;
  const deletionGate = new Promise<void>((resolve) => { releaseDelete = resolve; });
  let signalDeleteLocked!: () => void;
  const deleteHasLock = new Promise<void>((resolve) => { signalDeleteLocked = resolve; });
  const bookId = randomUUID();
  let deletion: Promise<void> | undefined;
  let writeOutcome: Promise<{ ok: true } | { ok: false; error: unknown }> | undefined;

  try {
    await saveBook({ id: bookId, title: "删除竞争" }, randomUUID());
    deletion = deleteBook(bookId, async () => {
      signalDeleteLocked();
      await deletionGate;
    });
    await deleteHasLock;

    writeOutcome = putBookFile(bookId, "story/world.md", "世界观", { memorySources: true }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await waitForBookRowLockWait(pool, applicationName);

    releaseDelete();
    await deletion;
    const result = await writeOutcome;
    expect.soft(result.ok).toBe(false);
    if (!result.ok) expect.soft(result.error).toMatchObject({ message: "BOOK_DELETED_DURING_WRITE" });
    const putCalls = vi.mocked(s3.send).mock.calls.filter(([command]) => command.constructor.name === "PutObjectCommand");
    expect.soft(putCalls).toHaveLength(0);

    await putBookFile(randomUUID(), "story/world.md", "暂存", { memorySources: true });
    const stagingPutCalls = vi.mocked(s3.send).mock.calls.filter(([command]) => command.constructor.name === "PutObjectCommand");
    expect.soft(stagingPutCalls).toHaveLength(1);
  } finally {
    releaseDelete();
    await deletion?.catch(() => undefined);
    if (writeOutcome) await writeOutcome;
    __setPoolForTest(original);
    __setS3ForTest(null);
    await pool.end();
  }
});

async function waitForBookRowLockWait(pool: Pool, applicationName: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await pool.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
       WHERE application_name = $1
         AND wait_event_type = 'Lock'
         AND query LIKE '%memory_source_version FROM book WHERE slug=$1 FOR UPDATE%'`,
      [applicationName],
    );
    if (result.rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("putBookFile never waited on the deleted book row lock");
}
