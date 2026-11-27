/**
 * 跨机器写锁。
 *
 * 现有的写锁是本机文件锁（books/<id>/.write.lock + 进程内 Map）：一台机器
 * 一个进程内有效，起第二个实例就完全失效——两边同时写同一本书，互相覆盖。
 * 这一条是「加机器」的硬阻塞。
 *
 * 用例模拟的正是那个场景：**两个独立的后端实例**（各自一份 backend 调用），
 * 同一本书只能有一个拿到锁。
 *
 * 需要 SKOOB_DATABASE_URL；缺了整体跳过。
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { pgBookLockBackend } from "../db/book-lock-store.js";
import { queryStrict } from "../db/pool.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

beforeAll(async () => { if (hasCatalogDatabase) pg = await createPgCatalogSchema("booklock"); }, 60_000);
beforeEach(async () => { if (hasCatalogDatabase) await pg.truncateAll(); });
afterAll(async () => { if (pg) await pg.cleanup(); });

describeDb("跨机器写锁", () => {
  it("第二个实例拿不到同一本书 —— 这正是文件锁挡不住的那件事", async () => {
    const first = await pgBookLockBackend.acquire("book-a");
    expect(first).not.toBeNull();

    // 另一个实例（同一段代码，另一次 acquire）
    const second = await pgBookLockBackend.acquire("book-a");
    expect(second).toBeNull();

    await first!.release();
    // 放开之后才轮到它
    const third = await pgBookLockBackend.acquire("book-a");
    expect(third).not.toBeNull();
    await third!.release();
  });

  it("不同的书互不影响", async () => {
    const a = await pgBookLockBackend.acquire("book-a");
    const b = await pgBookLockBackend.acquire("book-b");
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    await a!.release();
    await b!.release();
  });

  it("持有者卡死（心跳停了）→ 租约过期后别人能接管", async () => {
    const held = await pgBookLockBackend.acquire("book-a");
    expect(held).not.toBeNull();
    // 模拟进程被 kill -9：没人再续期，心跳停在 4 分钟前
    await queryStrict(
      "UPDATE book_write_lock SET heartbeat_at = now() - interval '4 minutes' WHERE book_id = $1",
      ["book-a"],
    );
    const taken = await pgBookLockBackend.acquire("book-a");
    expect(taken).not.toBeNull();
    await taken!.release();
  });

  it("超时被接管后，原持有者的 release 不会误删新持有者的锁", async () => {
    /*
     * 这是最阴的一种：A 卡住 → 租约过期 → B 接管 → A 醒过来释放。
     * 不比对 token 的话 A 会把 B 正持有的锁删掉，两个进程同时写同一本书——
     * 而且没有任何报错。
     */
    const a = await pgBookLockBackend.acquire("book-a");
    await queryStrict(
      "UPDATE book_write_lock SET heartbeat_at = now() - interval '4 minutes' WHERE book_id = $1",
      ["book-a"],
    );
    const b = await pgBookLockBackend.acquire("book-a");
    expect(b).not.toBeNull();

    await a!.release();   // A 迟到的释放

    // B 的锁必须还在
    const rows = await queryStrict<{ n: string }>(
      "SELECT count(*)::text AS n FROM book_write_lock WHERE book_id = $1", ["book-a"],
    );
    expect(rows[0]!.n).toBe("1");
    // 而且此刻别人依然拿不到
    expect(await pgBookLockBackend.acquire("book-a")).toBeNull();
    await b!.release();
  });

  it("重复 release 安全 —— 调用方的 finally 可能跑两次", async () => {
    const lease = await pgBookLockBackend.acquire("book-a");
    await lease!.release();
    await expect(lease!.release()).resolves.toBeUndefined();
  });
});
