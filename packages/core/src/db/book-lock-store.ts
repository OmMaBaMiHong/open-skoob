/**
 * 跨机器写锁的 PG 实现（租约 + 心跳）。
 *
 * 语义与本机文件锁一致，只是把「谁在写」放到所有实例都看得见的地方：
 *   拿锁   INSERT，冲突时只在**对方租约已过期**的情况下抢过来
 *   续期   每 30s 更新 heartbeat_at
 *   释放   DELETE，且要求 token 一致
 *
 * token 比对是关键：A 卡住超时、B 接管之后，A 醒过来会去释放锁——
 * 不比 token 就会把 B 正持有的锁删掉，两个进程同时写同一本书。
 */
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { queryStrict } from "./pool.js";
import { assertBookExecutionWritable } from "./book-execution-transfer.js";
import type { BookLockBackend, BookLockLease } from "../state/book-lock-port.js";

/** 与 state/manager.ts 的 BOOK_LOCK_* 同口径。 */
const HEARTBEAT_MS = 30_000;
const LEASE_MS = 3 * 60_000;

async function heartbeat(bookId: string, token: string): Promise<void> {
  await queryStrict(
    "UPDATE book_write_lock SET heartbeat_at = now() WHERE book_id = $1 AND token = $2",
    [bookId, token],
  );
}

export const pgBookLockBackend: BookLockBackend = {
  async acquire(bookId: string): Promise<BookLockLease | null> {
    await assertBookExecutionWritable(bookId, true);
    const token = randomUUID();
    const holder = `${hostname()}#${process.pid}`;

    /*
     * 冲突时只在对方**心跳过期**才抢。`WHERE` 放在 DO UPDATE 上，
     * 抢不到时返回 0 行——这正是「被别人正常持有」的表达。
     */
    const rows = await queryStrict<{ token: string }>(
      `INSERT INTO book_write_lock (book_id, token, holder)
       VALUES ($1, $2, $3)
       ON CONFLICT (book_id) DO UPDATE
         SET token = EXCLUDED.token, holder = EXCLUDED.holder,
             acquired_at = now(), heartbeat_at = now()
         WHERE book_write_lock.heartbeat_at < now() - ($4 || ' milliseconds')::interval
       RETURNING token`,
      [bookId, token, holder, String(LEASE_MS)],
    );
    if (rows.length === 0 || rows[0]!.token !== token) return null;

    /*
     * 续期。失败只警告不抛：一次网络抖动不该中断正在进行的写作；
     * 真的长时间续不上，租约自然过期，别人接手——这正是租约该有的行为。
     */
    const timer = setInterval(() => {
      void heartbeat(bookId, token).catch((error: unknown) => {
        console.warn(
          `[book-lock] 续期失败（${bookId}）：${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, HEARTBEAT_MS);
    timer.unref?.();

    let released = false;
    return {
      async release(): Promise<void> {
        if (released) return;
        released = true;
        clearInterval(timer);
        // token 一致才删——见文件头。
        await queryStrict(
          "DELETE FROM book_write_lock WHERE book_id = $1 AND token = $2",
          [bookId, token],
        ).catch((error: unknown) => {
          console.warn(
            `[book-lock] 释放失败（${bookId}）：${error instanceof Error ? error.message : String(error)}`
            + "——租约会在 3 分钟后自然过期。",
          );
        });
      },
    };
  },
};
