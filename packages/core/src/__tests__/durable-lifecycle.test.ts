import { afterEach, expect, it, vi } from "vitest";
import { createExecutionLeasePump, runToolReceiptLifecycle } from "../agent/runtime/durable-lifecycle.js";
afterEach(() => vi.useRealTimers());
it("serializes renewal and polling, preserving host cadence and stopping later polls", async () => {
  vi.useFakeTimers();
  const controller = new AbortController(), order: string[] = [];
  let release!: () => void;
  const pump = createExecutionLeasePump({ signal: controller.signal, pollIntervalMs: 300, renewIntervalMs: 10000,
    renew: async () => { order.push("renew"); await new Promise<void>(resolve => { release = resolve; }); },
    poll: async () => { order.push("poll"); }, onError: error => { throw error; } });
  await vi.advanceTimersByTimeAsync(10200);
  expect(order.filter(value => value === "renew")).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1200);
  expect(order.filter(value => value === "renew")).toHaveLength(1);
  release(); await Promise.resolve(); await Promise.resolve();
  expect(order.at(-1)).toBe("poll");
  pump.stop(); const count = order.length;
  await vi.advanceTimersByTimeAsync(20000); expect(order).toHaveLength(count);
});
it("returns committed evidence without invoking or settling it again", async () => {
  const invoke = vi.fn(), settle = vi.fn(), start = vi.fn();
  expect(await runToolReceiptLifecycle({ prepare: async () => ({ result: "original paid result" }),
    restore: receipt => ({ value: receipt.result }), start, invoke, settle })).toBe("original paid result");
  expect(start).not.toHaveBeenCalled(); expect(invoke).not.toHaveBeenCalled(); expect(settle).not.toHaveBeenCalled();
});
it("does not interpret a failed durable start as an execution failure or invoke the tool", async () => {
  const invoke = vi.fn(), onError = vi.fn(), settle = vi.fn();
  await expect(runToolReceiptLifecycle({ prepare: async () => ({}), restore: () => undefined,
    start: async () => { throw new Error("lease lost"); }, invoke, settle, onError })).rejects.toThrow("lease lost");
  expect(invoke).not.toHaveBeenCalled(); expect(settle).not.toHaveBeenCalled(); expect(onError).not.toHaveBeenCalled();
});
it.each([false, true])("retains the host's cancellation-drain lease policy (continue=%s)", async continueOnAbort => {
  const controller = new AbortController(), renew = vi.fn(async () => {});
  const pump = createExecutionLeasePump({ signal: controller.signal, pollIntervalMs: 15000, renewIntervalMs: 0, continueOnAbort,
    renew, onError: error => { throw error; } });
  controller.abort(); await pump.tick(); pump.stop();
  expect(renew).toHaveBeenCalledTimes(continueOnAbort ? 1 : 0);
});
