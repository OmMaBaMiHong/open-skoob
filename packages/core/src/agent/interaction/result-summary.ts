/**
 * Adapted from oh-my-pi packages/coding-agent/src/task/result-summary.ts
 * at d49918fab2dba3986927f2d46721629ed0f3a02c.
 * Extracted fallback and line preview; explicit host status/reference replace registry and TUI.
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

export type TaskResultStatus = 'completed' | 'failed' | 'cancelled' | 'partial';

/** The host supplies the actual status and a durable, retrievable receipt or artifact reference. */
export interface TaskResultInput {
  status: TaskResultStatus;
  output: string;
  stderr: string;
  requests: number;
  persistentRef?: string;
  error?: string;
}

export interface TaskResultSummary {
  status: TaskResultStatus;
  preview: string;
  truncated: boolean;
  persistentRef?: string;
  error?: string;
}

const FULL_OUTPUT_THRESHOLD = 5000;

export function formatResultOutputFallback(result: Pick<TaskResultInput, 'output' | 'stderr' | 'requests'>): string {
  const base = result.output.trim() || result.stderr.trim();
  if (base) return base;
  return result.requests > 0 ? `(no output) after ${result.requests} req` : '(no output)';
}

function previewHead(output: string): string {
  const slice = output.slice(0, FULL_OUTPUT_THRESHOLD);
  const lastNewline = slice.lastIndexOf('\n');
  return lastNewline >= FULL_OUTPUT_THRESHOLD / 2 ? slice.slice(0, lastNewline) : slice;
}

/** Pure preview projection. The caller keeps the original result and owns reference retrieval. */
export function formatTaskResultSummary(result: TaskResultInput): TaskResultSummary {
  const output = formatResultOutputFallback(result);
  const persistentRef = result.persistentRef?.trim() ? result.persistentRef : undefined;
  const truncated = output.length > FULL_OUTPUT_THRESHOLD && persistentRef !== undefined;
  return {
    status: result.status,
    preview: truncated ? previewHead(output) : output,
    truncated,
    ...(persistentRef ? { persistentRef } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
  };
}
