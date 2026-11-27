import { afterEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ getBoards: vi.fn() }));
vi.mock("@skoob/tianmo", () => ({
  HotboardService: class { getBoards = mocks.getBoards; }, HOTBOARD_SOURCES: [],
}));
vi.mock("@skoob/core/db", () => ({ listHotboardSubscriptions: async () => [] }));
import { createStudioHotboardRuntime } from "./hotboard-runtime.js";
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });
it("keeps the periodic collector scheduled when the startup collection fails", async () => {
  vi.useFakeTimers();
  mocks.getBoards.mockRejectedValueOnce(new Error("temporary outage")).mockResolvedValue({ boards: [] });
  const runtime = createStudioHotboardRuntime({ projectRoot: "/test", refreshIntervalMs: 60_000 });
  try {
    await expect(runtime.start()).rejects.toThrow("temporary outage");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.getBoards).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.getBoards).toHaveBeenCalledTimes(3);
  } finally { runtime.close(); }
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.getBoards).toHaveBeenCalledTimes(3);
});
