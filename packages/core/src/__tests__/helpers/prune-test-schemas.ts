/**
 * 清理**上一次跑测试留下的** schema。
 *
 * 夹具给每个用例建一个独立 schema，用完 `cleanup()` 删掉。但测试进程被
 * Ctrl-C、被 vitest 超时杀、或者崩了的时候，`cleanup()` 不会执行，schema 就留在库里。
 *
 * 实测代价（2026-09-21）：开发库里攒了 **4710 个** `wftest_*` 残留，
 * 把整库撑到 1.4 GB（真实业务数据只有 24 MB）。更要命的是 `pg_dump` 直接跑不动——
 * 它要一次性锁住所有表，几千个 schema 把 `max_locks_per_transaction` 撑爆，
 * 报 `out of shared memory`。想备份或迁移数据的那天才发现备份是做不出来的。
 *
 * 判据是 schema 名里带的 **pid**：那个进程还活着就别碰（可能是并行的另一个
 * 测试进程），死了就说明它的 `cleanup()` 永远不会来了。
 * pid 会回收，但回收只会让我们**少删**一个，不会误删活着的——方向是安全的。
 */
import type { Pool } from "pg";

/** 各夹具的 schema 前缀，格式都是 `<前缀>_<pid>_<序号>[_标签]`。 */
const TEST_SCHEMA_RE = /^(?:wftest|cattest|migtest)_(\d+)_/u;

function isProcessAlive(pid: number): boolean {
  try {
    // 信号 0 不发信号，只做「这个进程在不在、我能不能给它发信号」的检查。
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = 进程在，只是不属于当前用户 —— 也算活着，别删。
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 删掉所有「创建进程已经不在了」的测试 schema。
 *
 * @returns 删掉的个数。
 */
export async function pruneStaleTestSchemas(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ nspname: string }>(
    `SELECT nspname FROM pg_namespace
      WHERE nspname ~ '^(wftest|cattest|migtest)_[0-9]+_'`,
  );
  let dropped = 0;
  for (const { nspname } of rows) {
    const pid = Number(TEST_SCHEMA_RE.exec(nspname)?.[1]);
    if (!Number.isFinite(pid) || pid === process.pid || isProcessAlive(pid)) continue;
    // 名字来自 pg_catalog 且刚被上面的正则校验过形状，拼进 DDL 是安全的。
    await pool.query(`DROP SCHEMA IF EXISTS ${nspname} CASCADE`);
    dropped += 1;
  }
  if (dropped > 0) console.warn(`[测试夹具] 清掉 ${dropped} 个上次跑测试遗留的 schema`);
  return dropped;
}
