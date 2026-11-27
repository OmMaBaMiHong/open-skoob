/**
 * Adapted from oh-my-pi packages/coding-agent/test/task/parallel.test.ts
 * at d49918fab2dba3986927f2d46721629ed0f3a02c (MIT).
 * Copyright (c) 2025 Mario Zechner
 * Copyright (c) 2025-2026 Can Bölük
 * Copyright (c) 2026 Stencil Labs, Inc.
 * Full license: licenses/oh-my-pi-MIT.txt
 */
import { describe, expect, it, vi } from 'vitest';
import { mapWithConcurrencySettled } from '../agent/delegation/parallel.js';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('mapWithConcurrencySettled', () => {
  it('waits for valid siblings after one item rejects and keeps input order', async () => {
    const started: number[] = [];
    const secondGate = gate();
    const thirdStarted = gate();
    const failure = new Error('first failed');
    let finished = false;
    const pending = mapWithConcurrencySettled([0, 1, 2], 2, async (item) => {
      started.push(item);
      if (item === 0) throw failure;
      if (item === 1) await secondGate.promise;
      if (item === 2) thirdStarted.resolve();
      return `item-${item}`;
    });
    void pending.then(() => { finished = true; });
    await thirdStarted.promise;
    expect(finished).toBe(false);
    secondGate.resolve();
    expect(await pending).toEqual({
      results: [
        { status: 'rejected', reason: failure },
        { status: 'fulfilled', value: 'item-1' },
        { status: 'fulfilled', value: 'item-2' },
      ],
      aborted: false,
    });
    expect(started).toEqual([0, 1, 2]);
  });

  it('stops scheduling on cancellation and drains already launched work', async () => {
    const controller = new AbortController();
    const release = gate();
    const started: number[] = [];
    let finished = false;
    const pending = mapWithConcurrencySettled([0, 1], 1, async (item, index, signal) => {
      expect(index).toBe(item);
      expect(signal).toBe(controller.signal);
      started.push(item);
      await release.promise;
      return item;
    }, controller.signal);
    void pending.then(() => { finished = true; });
    controller.abort();
    await Promise.resolve();
    expect(finished).toBe(false);
    release.resolve();
    expect(await pending).toEqual({
      results: [{ status: 'fulfilled', value: 0 }, undefined],
      aborted: true,
    });
    expect(started).toEqual([0]);
  });

  it('preserves abort rejection alongside successful work', async () => {
    const controller = new AbortController();
    const failure = new Error('cancelled by parent');
    const pending = mapWithConcurrencySettled([0, 1, 2], 2, async (item, _index, signal) => {
      if (item === 0) return 'saved';
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return 'unreachable';
    }, controller.signal);
    controller.abort(failure);
    expect(await pending).toEqual({
      results: [
        { status: 'fulfilled', value: 'saved' },
        { status: 'rejected', reason: failure },
        undefined,
      ],
      aborted: true,
    });
  });

  it('does not launch work when already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const task = vi.fn(async () => 1);
    const result = await mapWithConcurrencySettled([0, 1], 2, task, controller.signal);
    expect(task).not.toHaveBeenCalled();
    expect(result).toEqual({ results: [undefined, undefined], aborted: true });
  });

  it('never exceeds the requested concurrency', async () => {
    const release = gate();
    const started: number[] = [];
    let active = 0;
    let peak = 0;
    const pending = mapWithConcurrencySettled([0, 1, 2, 3, 4], 2, async (item) => {
      started.push(item);
      peak = Math.max(peak, ++active);
      await release.promise;
      active--;
      return item;
    });
    expect(started).toEqual([0, 1]);
    release.resolve();
    const result = await pending;
    expect(peak).toBe(2);
    expect(result.results).toHaveLength(5);
    expect(result.results.every((entry) => entry?.status === 'fulfilled')).toBe(true);
  });

  it('accepts empty input without launching work', async () => {
    const task = vi.fn(async () => 1);
    expect(await mapWithConcurrencySettled([], 2, task)).toEqual({ results: [], aborted: false });
    expect(task).not.toHaveBeenCalled();
  });

  it('captures synchronous throws without cancelling siblings', async () => {
    const failure = new Error('sync failure');
    const result = await mapWithConcurrencySettled([0, 1], 1, (item) => {
      if (item === 0) throw failure;
      return Promise.resolve(item);
    });
    expect(result.results).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'fulfilled', value: 1 },
    ]);
  });

  it.each([0, -1, 0.5, 1.5, Infinity, NaN])('rejects unsafe concurrency %s before launching', async (concurrency) => {
    const task = vi.fn(async () => 1);
    await expect(mapWithConcurrencySettled([0, 1], concurrency, task)).rejects.toThrow('positive integer');
    expect(task).not.toHaveBeenCalled();
  });
});
