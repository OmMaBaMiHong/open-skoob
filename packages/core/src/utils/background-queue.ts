import { AsyncResource } from "node:async_hooks";

/** Bounds in-process work; durable workflow state remains in PostgreSQL. */
export class BackgroundQueue {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly concurrency = 4, private readonly maxQueued = 128) {}
  run<T>(execute: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.active >= this.concurrency && this.waiting.length >= this.maxQueued) {
      return Promise.reject(new Error("后台任务队列已满，请稍后重试"));
    }
    const boundExecute = AsyncResource.bind(execute);
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        const index = this.waiting.indexOf(start);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(signal?.reason ?? new Error("任务已取消"));
      };
      const start = () => {
        signal?.removeEventListener("abort", cancel);
        this.active++;
        void Promise.resolve().then(() => { signal?.throwIfAborted(); return boundExecute(); }).then(resolve, reject).finally(() => {
          this.active--;
          this.waiting.shift()?.();
        });
      };
      if (this.active < this.concurrency) start();
      else { this.waiting.push(start); signal?.addEventListener("abort", cancel, { once: true }); }
    });
  }
}
