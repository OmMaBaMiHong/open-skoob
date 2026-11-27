import { afterEach, expect, it, vi } from "vitest";
import { StudioTaskScheduler } from "./task-scheduler.js";

afterEach(() => { vi.useRealTimers(); });

it("keeps other domains moving and coalesces wakeups for a busy domain", async () => {
  vi.useFakeTimers();
  const scheduler = new StudioTaskScheduler();
  const pending = Promise.withResolvers<void>();
  const writing = vi.fn<() => Promise<void>>().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
  const general = vi.fn(async () => {});
  scheduler.register("writing", writing);
  scheduler.register("general", general);
  scheduler.start();
  await vi.advanceTimersByTimeAsync(0);

  scheduler.wake("writing");
  scheduler.wake("writing");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(general).toHaveBeenCalledTimes(2);
  expect(writing).toHaveBeenCalledTimes(1);

  pending.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(writing).toHaveBeenCalledTimes(2);

  scheduler.stop();
  scheduler.wake("writing");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(writing).toHaveBeenCalledTimes(2);
  scheduler.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(writing).toHaveBeenCalledTimes(3);
  scheduler.stop();
});
