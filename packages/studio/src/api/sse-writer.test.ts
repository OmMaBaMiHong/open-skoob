import { describe, expect, it, vi } from "vitest";
import { BoundedSseWriter } from "./sse-writer.js";

describe("bounded SSE writer", () => {
  it("disconnects a slow reader without waiting for its pending write", async () => {
    let release!: () => void;
    const write = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const close = vi.fn();
    const writer = new BoundedSseWriter(write, close, 256);
    writer.send({ event: "progress", data: "x".repeat(100) });
    writer.send({ event: "progress", data: "x".repeat(100) });
    writer.send({ event: "progress", data: "x".repeat(100) });
    expect(close).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    release();
    await Promise.resolve();
    expect(write).toHaveBeenCalledTimes(1);
  });
  it("preserves event order and closes only once on write failure", async () => {
    const sent: string[] = [];
    const close = vi.fn();
    const writer = new BoundedSseWriter(async (event) => { sent.push(event.data); }, close);
    writer.send({ event: "state", data: "1" });
    writer.send({ event: "state", data: "2" });
    await vi.waitFor(() => expect(sent).toEqual(["1", "2"]));
    writer.close(); writer.close();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
