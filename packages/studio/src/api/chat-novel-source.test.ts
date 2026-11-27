import { describe, expect, it, vi } from "vitest";
import { resolveChatNovelSource } from "./chat-novel-source.js";

describe("chat novel source selection", () => {
  const uploaded = { filename: "故事.txt", storedPath: "uploads/session/new.txt" };
  const ports = () => ({
    findExisting: vi.fn(async () => ({ sourceId: "old-novel", title: "故事" })),
    ingest: vi.fn(async () => undefined),
    acquire: vi.fn(async () => ({ sourceId: "remote-novel", title: "故事" })),
  });
  it("uses the uploaded original before any same-title catalog entry", async () => {
    const io = ports();
    const result = await resolveChatNovelSource({ title: "故事", fileName: "故事.txt" }, [uploaded], io);
    expect(io.findExisting).not.toHaveBeenCalled();
    expect(io.acquire).not.toHaveBeenCalled();
    expect(io.ingest).toHaveBeenCalledWith(expect.objectContaining({ uploaded, sourceId: result.sourceId }));
    expect(result.sourceId).not.toBe("old-novel");
  });
  it("selects the unique uploaded text for a bare deconstruct request", async () => {
    const io = ports();
    await resolveChatNovelSource({ title: "故事" }, [uploaded], io);
    expect(io.ingest).toHaveBeenCalledOnce();
    expect(io.findExisting).not.toHaveBeenCalled();
  });
  it("does not silently substitute missing or ambiguous uploads", async () => {
    for (const [input, files] of [
      [{ title: "故事", fileName: "缺失.txt" }, [uploaded]],
      [{ title: "故事" }, [uploaded, { ...uploaded, filename: "另一部.txt" }]],
      [{ title: "故事", fileName: "故事.txt" }, [uploaded, { ...uploaded, storedPath: "uploads/session/other.txt" }]],
    ] as const) {
      const io = ports();
      await expect(resolveChatNovelSource(input, files, io)).rejects.toThrow();
      expect(io.findExisting).not.toHaveBeenCalled();
      expect(io.acquire).not.toHaveBeenCalled();
      expect(io.ingest).not.toHaveBeenCalled();
    }
  });
  it("keeps distinct same-name originals separate and a selected original stable", async () => {
    const input = { title: "故事" };
    const first = await resolveChatNovelSource(input, [uploaded], ports());
    const again = await resolveChatNovelSource(input, [uploaded], ports());
    const other = await resolveChatNovelSource(input, [{ ...uploaded, storedPath: "uploads/other/new.txt" }], ports());
    expect(first.sourceId).toBe(again.sourceId);
    expect(first.sourceId).not.toBe(other.sourceId);
  });
  it("retains the catalog lookup when no novel was uploaded", async () => {
    const io = ports();
    expect(await resolveChatNovelSource({ title: "故事" }, [], io)).toEqual({ sourceId: "old-novel", title: "故事" });
    expect(io.ingest).not.toHaveBeenCalled();
  });
});
