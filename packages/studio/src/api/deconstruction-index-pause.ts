import { getPool, isDeconstructionPaused } from "@skoob/core/db";
import { sharedWorkbenchEventHub, type WorkbenchEventHub } from "./workbench-event-hub.js";

type PauseDependencies = {
  events?: Pick<WorkbenchEventHub, "watch">;
  isPaused(slug: string): Promise<boolean>;
};

/** Pause only the optional inference waiter; primary chapter writes keep their execution signal. */
export async function withDeconstructionIndexPause<T>(slug: string, executionSignal: AbortSignal | undefined,
  execute: (inferenceSignal: AbortSignal, shouldDefer: () => Promise<boolean>) => Promise<T>,
  dependencies?: PauseDependencies): Promise<T> {
  const pool = dependencies ? null : getPool();
  const { events, isPaused } = dependencies ?? { events: pool ? sharedWorkbenchEventHub(pool) : undefined, isPaused: isDeconstructionPaused };
  const paused = new AbortController();
  const signal = executionSignal ? AbortSignal.any([executionSignal, paused.signal]) : paused.signal;
  let closed = false;
  const refresh = async (): Promise<boolean> => {
    if (paused.signal.aborted) return true;
    if (await isPaused(slug)) paused.abort(new DOMException("Deconstruction paused; index vectors remain pending", "AbortError"));
    return paused.signal.aborted;
  };
  let unwatch: (() => void) | undefined;
  try {
    try {
      unwatch = await events?.watch(slug, () => {
        if (!closed) void refresh().catch(error => paused.abort(error));
      });
      await refresh();
    } catch (error) {
      // A missing observer must not make optional inference block a future pause.
      paused.abort(error);
      console.warn(`[拆书·索引] ${slug} 暂停通知不可用，向量保留待补：${String(error)}`);
    }
    return await execute(signal, refresh);
  } finally { closed = true; unwatch?.(); }
}
