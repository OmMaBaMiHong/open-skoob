import { expect, it, vi } from "vitest";
import { withDeconstructionIndexPause } from "./deconstruction-index-pause.js";

it("ends an optional index waiter on the existing pause notification without cancelling primary writes", async () => {
  let paused = false;
  let wake!: () => void;
  const primary = new AbortController();
  const unwatch = vi.fn();
  const started = vi.fn();
  const operation = withDeconstructionIndexPause("book", primary.signal, async signal => {
    started();
    return await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }, { isPaused: async () => paused, events: { watch: async (_slug, listener) => { wake = listener; return unwatch; } } });
  const ended = expect(operation).rejects.toThrow("Deconstruction paused");
  await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
  paused = true;
  wake();
  await ended;
  expect(primary.signal.aborted).toBe(false);
  expect(unwatch).toHaveBeenCalledOnce();
});

it("allows chunk persistence with inference deferred when pause was committed before subscription", async () => {
  const persisted = vi.fn();
  await withDeconstructionIndexPause("book", undefined, async (signal, shouldDefer) => {
    persisted();
    expect(signal.aborted).toBe(true);
    expect(await shouldDefer()).toBe(true);
  }, { isPaused: async () => true });
  expect(persisted).toHaveBeenCalledOnce();
});
