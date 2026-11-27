/**
 * Adapted from oh-my-pi packages/agent/src/agent-loop.ts (shared/exclusive barriers)
 * at d49918fab2dba3986927f2d46721629ed0f3a02c.
 * Mechanism adaptation: FIFO bounded queue, default exclusive, host execution and cancellation.
 *
 * MIT License
 *
 * Copyright (c) 2025 Mario Zechner
 * Copyright (c) 2025-2026 Can Bölük
 * Copyright (c) 2026 Stencil Labs, Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

export type ToolConcurrencyMode = 'shared' | 'exclusive';

export interface ToolScheduler {
  run<T>(
    mode: ToolConcurrencyMode | undefined,
    work: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
}

interface QueuedTool {
  mode: ToolConcurrencyMode;
  start(): void;
}

/**
 * FIFO shared/exclusive gate around the host's one tool execution.
 * Queued cancellation rejects without executing; in-flight work must cooperate
 * with its signal and keeps the gate until it settles. Failures release the gate.
 */
export function createToolScheduler(concurrency = 2): ToolScheduler {
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
    throw new RangeError('Concurrency must be a positive safe integer');
  }
  const queue: QueuedTool[] = [];
  let active = 0;
  let exclusive = false;

  const drain = (): void => {
    while (queue.length > 0 && !exclusive && active < concurrency) {
      const next = queue[0]!;
      if (next.mode === 'exclusive' && active > 0) return;
      queue.shift();
      active++;
      exclusive = next.mode === 'exclusive';
      next.start();
    }
  };

  return {
    run<T>(mode: ToolConcurrencyMode | undefined, work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
      const workerSignal = signal ?? new AbortController().signal;
      if (workerSignal.aborted) {
        return Promise.reject(workerSignal.reason ?? new DOMException('Tool execution cancelled', 'AbortError'));
      }
      return new Promise<T>((resolve, reject) => {
        const cancel = (): void => {
          const index = queue.indexOf(entry);
          if (index < 0) return;
          queue.splice(index, 1);
          workerSignal.removeEventListener('abort', cancel);
          reject(workerSignal.reason ?? new DOMException('Tool execution cancelled', 'AbortError'));
          drain();
        };
        const entry: QueuedTool = {
          mode: mode ?? 'exclusive',
          start() {
            workerSignal.removeEventListener('abort', cancel);
            void Promise.resolve().then(() => {
              workerSignal.throwIfAborted();
              return work(workerSignal);
            }).then(resolve, reject).finally(() => {
              active--;
              if (entry.mode === 'exclusive') exclusive = false;
              drain();
            });
          },
        };
        queue.push(entry);
        workerSignal.addEventListener('abort', cancel, { once: true });
        drain();
      });
    },
  };
}
