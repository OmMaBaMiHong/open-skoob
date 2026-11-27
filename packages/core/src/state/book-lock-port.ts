/**
 * 跨机器写锁的端口。
 *
 * core 里的写锁是本机文件锁——一台机器有效，多实例就失效。真正的跨机器锁
 * 要落在 PG 上，而 core 的主 barrel 不能依赖 pg（engine-boundary 那条线）。
 * 所以这里只定义「拿得到 / 拿不到」，实现由宿主在边界上注入。
 *
 * 没注入时退化成只有文件锁：单机开发、CLI、单测走的就是这条，行为与从前一致。
 */

export interface BookLockLease {
  /** 释放。重复调用要安全——调用方的 finally 可能执行两次。 */
  release(): Promise<void>;
}

export interface BookLockBackend {
  /**
   * 尝试拿这本书的写锁。
   * 拿到返回租约；**已被别人持有返回 null**（不是抛错）——
   * 「被占用」是正常状态，不该和「锁服务坏了」用同一种方式表达。
   */
  acquire(bookId: string): Promise<BookLockLease | null>;
}

let backend: BookLockBackend | null = null;

/** 宿主启动时注入。传 null 卸载（单测用）。 */
export function setBookLockBackend(next: BookLockBackend | null): void {
  backend = next;
}

export function hasBookLockBackend(): boolean {
  return backend !== null;
}

/**
 * 拿分布式锁。没装后端时返回一个空租约——表示「这一层不管，交给文件锁」。
 *
 * 后端**抛错**时不吞：锁服务连不上却继续写，等于回到没有锁的状态，
 * 而那正是要修的问题。宁可这次写作失败。
 */
export async function acquireDistributedBookLock(bookId: string): Promise<BookLockLease | null> {
  if (!backend) return { release: async () => {} };
  return backend.acquire(bookId);
}
