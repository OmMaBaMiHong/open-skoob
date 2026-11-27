import { afterEach, expect, it, vi } from "vitest";
import { createWorkflowLeaseHeartbeat } from "../workflow/lease-heartbeat.js";
afterEach(() => vi.useRealTimers());
it("survives a transient renewal connection error within the confirmed lease", async () => {
  vi.useFakeTimers();
  const onLost = vi.fn(), renew = vi.fn().mockRejectedValueOnce(new Error("Connection terminated unexpectedly")).mockResolvedValue(true);
  const pump = createWorkflowLeaseHeartbeat({ signal: new AbortController().signal, leaseMs: 300000, heartbeatMs: 5000, claimedAt: Date.now(), now: Date.now, renew, onLost });
  await vi.advanceTimersByTimeAsync(15000);
  expect(renew).toHaveBeenCalledTimes(3); expect(onLost).not.toHaveBeenCalled(); pump.stop();
});
it("stops when the confirmed lease expires during a sustained database outage", async () => {
  vi.useFakeTimers(); const controller = new AbortController(), failure = new Error("database unavailable");
  const onLost = vi.fn(() => controller.abort());
  const pump = createWorkflowLeaseHeartbeat({ signal: controller.signal, leaseMs: 15000, heartbeatMs: 5000, claimedAt: Date.now(), now: Date.now,
    renew: async () => { throw failure; }, onLost });
  await vi.advanceTimersByTimeAsync(10000); expect(onLost).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000); expect(onLost).toHaveBeenCalledWith(failure); pump.stop();
});
it("stops immediately when renewal confirms another owner or a paused workflow", async () => {
  vi.useFakeTimers(); const onLost = vi.fn();
  const pump = createWorkflowLeaseHeartbeat({ signal: new AbortController().signal, leaseMs: 300000, heartbeatMs: 5000, claimedAt: Date.now(), now: Date.now,
    renew: async () => false, onLost });
  await vi.advanceTimersByTimeAsync(5000); expect(onLost).toHaveBeenCalledOnce(); pump.stop();
});
it("does not overlap slow renewals or keep scheduling after stop", async () => {
  vi.useFakeTimers(); let finish!: (value: boolean) => void;
  const renew=vi.fn(()=>new Promise<boolean>(resolve=>{finish=resolve;}));
  const pump=createWorkflowLeaseHeartbeat({signal:new AbortController().signal,leaseMs:300000,heartbeatMs:5000,claimedAt:Date.now(),now:Date.now,renew,onLost:vi.fn()});
  await vi.advanceTimersByTimeAsync(15000); expect(renew).toHaveBeenCalledOnce();
  finish(true); await Promise.resolve(); pump.stop();
  await vi.advanceTimersByTimeAsync(15000); expect(renew).toHaveBeenCalledOnce();
});
