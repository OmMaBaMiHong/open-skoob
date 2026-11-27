import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BookEvidenceReader, type BookEvidencePort } from "./book-evidence-reader.js";
import { chapterReviewEnabled } from "./review-tools.js";

function fixture() {
  const text = "林舟在第三日入城。".repeat(1500);
  const port: BookEvidencePort = {
    book: vi.fn(async () => ({ id: "own-book", title: "测试书", ownerUserId: "owner", updatedAt: "revision-1" } as never)),
    chapters: vi.fn(async () => [1, 2, 3, 4].map(number => ({ number, title: String(number), objectPath: `chapters/${number}.md`,
      contentSha256: createHash("sha256").update(text).digest("hex") } as never))),
    files: vi.fn(async () => ["story/outline/story_frame.md", "story/characters/林舟.md", "story/memory.db", "book.json", "story/../secrets.md"]),
    read: vi.fn(async () => text), memory: vi.fn(async () => ({ facts: [{ subject: "林舟", source_chapter: 2 }] })),
  };
  return { port, text };
}
describe("Skoob scoped OMP reads", () => {
  it("refuses another owner's book before reading chapters or files", async () => {
    const { port } = fixture();
    await expect(BookEvidenceReader.create("intruder", { bookId: "own-book", chapter: 3 }, port)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(port.chapters).not.toHaveBeenCalled(); expect(port.files).not.toHaveBeenCalled();
  });
  it("pins paged chapter bytes across concurrent agents and refuses future/cross-book/write reads", async () => {
    const { port, text } = fixture(); const reader = await BookEvidenceReader.create("owner", { bookId: "own-book", chapter: 3, contextFromChapter: 2 }, port);
    const [first, again] = await Promise.all([reader.invoke("skoob_read_chapter", { chapter: 3 }), reader.invoke("skoob_read_chapter", { chapter: 3 })]);
    expect(first).toEqual(again); expect(first).toMatchObject({ text: text.slice(0, 12000), nextOffset: 12000 });
    vi.mocked(port.read).mockResolvedValue("changed later");
    expect(await reader.invoke("skoob_read_chapter", { chapter: 3, offset: 12000 })).toMatchObject({ text: text.slice(12000), nextOffset: null });
    expect(port.read).toHaveBeenCalledTimes(1);
    for (const chapter of [1, 4]) await expect(reader.invoke("skoob_read_chapter", { chapter })).rejects.toMatchObject({ code: "CHAPTER_OUT_OF_SCOPE" });
    await expect(reader.invoke("skoob_read_chapter", { chapter: 3, bookId: "other" })).rejects.toThrow();
    await expect(reader.invoke("write", { path: "story/outline/story_frame.md" })).rejects.toMatchObject({ code: "OMP_TOOL_FORBIDDEN" });
    await expect(reader.invoke("skoob_read_story", { path: "story/../secrets.md" })).rejects.toMatchObject({ code: "SOURCE_OUT_OF_SCOPE" });
    expect(await reader.invoke("skoob_read_story", {})).toMatchObject({ files: ["story/characters/林舟.md", "story/outline/story_frame.md"] });
  });
  it("fails changed or unavailable chapters instead of reviewing empty/stale text", async () => {
    const { port } = fixture(); vi.mocked(port.read).mockResolvedValue("changed");
    const reader = await BookEvidenceReader.create("owner", { bookId: "own-book", chapter: 3 }, port);
    await expect(reader.invoke("skoob_read_chapter", { chapter: 3 })).rejects.toMatchObject({ code: "RESOURCE_REVISION_CHANGED" });
    vi.mocked(port.read).mockResolvedValue(null);
    await expect(reader.invoke("skoob_read_story", { path: "story/outline/story_frame.md" })).rejects.toMatchObject({ code: "SOURCE_UNAVAILABLE" });
  });
  it("rechecks ownership and binds the memory query to the book and target chapter", async () => {
    const { port } = fixture(); const reader = await BookEvidenceReader.create("owner", { bookId: "own-book", chapter: 3 }, port);
    await reader.invoke("skoob_search_memory", { query: "林舟" }); await reader.invoke("skoob_search_memory", { query: "林舟" });
    expect(port.memory).toHaveBeenCalledExactlyOnceWith("own-book", 3, "林舟");
    vi.mocked(port.book).mockResolvedValue(null);
    await expect(reader.invoke("skoob_search_memory", { query: "林舟" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("does not add the pilot to creation workflows or unlisted sessions", () => {
    expect(chapterReviewEnabled("pilot", {}, "pilot")).toBe(true);
    expect(chapterReviewEnabled("ordinary", {}, "pilot")).toBe(false);
    for (const creationMode of ["guided", "conversation", "film"] as const) expect(chapterReviewEnabled("pilot", { creationMode }, "pilot")).toBe(false);
  });
});
