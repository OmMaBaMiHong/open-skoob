/**
 * Adapted from oh-my-pi packages/coding-agent/src/task/parallel.ts
 * at d49918fab2dba3986927f2d46721629ed0f3a02c (MIT).
 * Copyright (c) 2025 Mario Zechner
 * Copyright (c) 2025-2026 Can Bölük
 * Copyright (c) 2026 Stencil Labs, Inc.
 * Full license: licenses/oh-my-pi-MIT.txt
 */

export interface ParallelSettledResult<R> {
  /** Input-ordered results; undefined entries were not launched after cancellation. */
  results: (PromiseSettledResult<R> | undefined)[];
  /** Whether the supplied signal was aborted before the launched work drained. */
  aborted: boolean;
}

/**
 * Run a bounded worker pool without failing fast. Cancellation stops new launches,
 * forwards the signal to workers, and waits for all launched work to settle.
 * In-flight work must cooperate with cancellation; this function does not kill it.
 */
export async function mapWithConcurrencySettled<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number, signal: AbortSignal) => Promise<R>,
  signal?: AbortSignal,
): Promise<ParallelSettledResult<R>> {
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
    throw new RangeError('Concurrency must be a positive integer');
  }
  const limit = Math.min(concurrency, items.length);
  const results: (PromiseSettledResult<R> | undefined)[] = new Array(items.length);
  const workerSignal = signal ?? new AbortController().signal;
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (!workerSignal.aborted) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        results[index] = { status: 'fulfilled', value: await fn(items[index], index, workerSignal) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return { results, aborted: workerSignal.aborted };
}
