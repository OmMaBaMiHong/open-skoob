import { describe, expect, it, vi } from "vitest";
import { ModelAdmission } from "../llm/model-admission.js";

describe("model admission", () => {
  it("bounds global and per-user concurrency without blocking another user", async () => {
    const gate = new ModelAdmission({ global: 2, user: 1, provider: 2, maxQueued: 10 });
    const releases: Array<() => void> = [];
    const started: string[] = [];
    const run = (user: string) => gate.run({ user, provider: "fake" }, undefined, async () => {
      started.push(user);
      await new Promise<void>((resolve) => releases.push(resolve));
    });
    const a = run("a"), a2 = run("a"), b = run("b");
    await vi.waitFor(() => expect(started).toEqual(["a", "b"]));
    releases[0]!();
    await vi.waitFor(() => expect(started).toEqual(["a", "b", "a"]));
    releases.forEach((release) => release());
    await Promise.all([a, a2, b]);
  });
  it("removes cancelled queued calls before they can reach a provider", async () => {
    const gate = new ModelAdmission({ global: 1, user: 1, provider: 1, maxQueued: 2 });
    let release!: () => void;
    const first = gate.run({ user: "a", provider: "fake" }, undefined, () => new Promise<void>((r) => { release = r; }));
    await vi.waitFor(() => expect(release).toBeDefined());
    const controller = new AbortController();
    const execute = vi.fn();
    const second = gate.run({ user: "a", provider: "fake" }, controller.signal, execute);
    const rejected = expect(second).rejects.toThrow();
    controller.abort();
    await rejected;
    release();
    await first;
    expect(execute).not.toHaveBeenCalled();
  });
  it("rejects overload instead of growing an unlimited queue", async () => {
    const gate = new ModelAdmission({ global: 1, user: 1, provider: 1, maxQueued: 0 });
    let release!: () => void;
    const first = gate.run({ user: "a", provider: "fake" }, undefined, () => new Promise<void>((r) => { release = r; }));
    await vi.waitFor(() => expect(release).toBeDefined());
    await expect(gate.run({ user: "b", provider: "fake" }, undefined, async () => {})).rejects.toThrow("繁忙");
    release();
    await first;
  });
});
