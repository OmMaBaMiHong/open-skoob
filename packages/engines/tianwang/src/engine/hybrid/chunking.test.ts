import { describe, expect, it } from "vitest";
import { chunkTianwangChapter, TIANWANG_CHUNK_OVERLAP, TIANWANG_CHUNK_SIZE } from "./chunking.js";

describe("chunkTianwangChapter", () => {
  it("returns a single chunk for short chapters", () => {
    const chunks = chunkTianwangChapter({ chapterNumber: 3, text: "短章节内容。" });
    expect(chunks).toEqual([{ chapterNumber: 3, chunkIndex: 0, text: "短章节内容。" }]);
  });

  it("splits long chapters into ordered non-empty chunks within the chapter", () => {
    const text = Array.from({ length: 400 }, (_, index) => `第${index}句,风起云涌。`).join("");
    const chunks = chunkTianwangChapter({ chapterNumber: 1, text });
    expect(chunks.length).toBeGreaterThan(1);
    for (const [position, chunk] of chunks.entries()) {
      expect(chunk.chunkIndex).toBe(position);
      expect(chunk.chapterNumber).toBe(1);
      expect(chunk.text.length).toBeGreaterThan(0);
    }
    expect(chunks[0]!.text.startsWith("第0句")).toBe(true);
  });

  it("exports sane defaults", () => {
    expect(TIANWANG_CHUNK_SIZE).toBe(700);
    expect(TIANWANG_CHUNK_OVERLAP).toBe(112);
  });
});
