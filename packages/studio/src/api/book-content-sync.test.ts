import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { getBookPersistence, setBookPersistence, __resetBookPersistence } from "@skoob/core";
import { chapterBody, chapterChunksMatchBody, startBookContentSync } from "./book-content-sync.js";

function memory() {
  const files = new Map<string, string>();
  return {
    async saveBook() {}, async loadBook() { return null; }, async listBooks() { return []; }, async deleteBook() {},
    async listChapters() { return []; }, async saveChapters() {},
    async putFile(bookId: string, rel: string, content: string) { files.set(`${bookId}/${rel}`, content); },
    async readFile(bookId: string, rel: string) { return files.get(`${bookId}/${rel}`) ?? null; },
    async listFiles(bookId: string) { return [...files.keys()].filter(k => k.startsWith(`${bookId}/`)).map(k => k.slice(bookId.length + 1)); },
    async deleteFile(bookId: string, rel: string) { files.delete(`${bookId}/${rel}`); },
  };
}
function withSnapshots(store: ReturnType<typeof memory>) {
  const readFileSnapshot = vi.fn(async (bookId: string, relPath: string) => {
    const content = await store.readFile(bookId, relPath);
    const contentSha256 = content === null ? null : createHash("sha256").update(content).digest("hex");
    return {
      content,
      objectPath: contentSha256 === null
        ? `books/${bookId}/${relPath}`
        : `books/${bookId}/.skoob-memory/${contentSha256}/${relPath}`,
      contentSha256,
      revisionId: contentSha256,
    };
  });
  return { ...store, readFileSnapshot };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

let stop: () => void;
const start = (d: Parameters<typeof startBookContentSync>[0]) => { const sync = startBookContentSync(d); stop = sync.stop; return sync; };
const deps = () => ({
  graphIdOf: vi.fn(async () => "graph-1"),
  chapterTitleOf: vi.fn(async () => "编号即规则"),
  setChapter: vi.fn(async () => undefined),
  clearChapterSource: vi.fn(async () => undefined),
  writeRoleProfile: vi.fn(async () => undefined),
  deleteChapterChunks: vi.fn(async () => undefined),
  ingestChapter: vi.fn(async () => undefined),
  debounceMs: 0,
});
beforeEach(() => setBookPersistence(memory() as never));
afterEach(() => { stop?.(); __resetBookPersistence(); });

it("re-syncs graph reference and RAG chunks from the truth source when a chapter changes (any writer)", async () => {
  const d = deps(); start(d);
  await getBookPersistence().putFile("book", "chapters/0001_两枚铭牌.md", "# 第1章 编号即规则\n\n修订后的正文");
  await tick();
  expect(d.setChapter).toHaveBeenCalledWith("graph-1", expect.objectContaining({ number: 1, title: "编号即规则", objectPath: "books/book/chapters/0001_两枚铭牌.md", wordCount: 6 }));
  expect(d.setChapter.mock.calls[0]![1]).not.toHaveProperty("content");
  expect(d.deleteChapterChunks).toHaveBeenCalledWith("book", 1);
  expect(d.ingestChapter).toHaveBeenCalledWith("book", { number: 1, title: "编号即规则", content: "修订后的正文" });
});

it("skips re-embedding when the body did not change, and keeps chunks when a renamed file still exists", async () => {
  const d = deps(); start(d);
  await getBookPersistence().putFile("book", "chapters/0001_a.md", "# 第1章 甲\n\n正文");
  await tick();
  await getBookPersistence().putFile("book", "chapters/0001_a.md", "# 第1章 甲（标题变了）\n\n正文");
  await tick();
  expect(d.ingestChapter).toHaveBeenCalledTimes(1);
  await getBookPersistence().putFile("book", "chapters/0001_b.md", "# 第1章 乙\n\n正文");
  await getBookPersistence().deleteFile("book", "chapters/0001_a.md");
  await tick();
  expect(d.deleteChapterChunks).toHaveBeenCalledTimes(1);
  expect(d.clearChapterSource).not.toHaveBeenCalled();
});

it("uses the immutable snapshot path and raw-file hash while reusing same-body RAG chunks", async () => {
  const store = memory();
  const snapshotStore = withSnapshots(store);
  setBookPersistence(snapshotStore as never);
  const d = deps(); start(d);
  const first = "# 第1章 甲\n\n正文";
  const second = "# 第1章 甲（标题变了）\n\n正文";
  await getBookPersistence().putFile("book", "chapters/0001_a.md", first);
  await tick();
  await getBookPersistence().putFile("book", "chapters/0001_a.md", second);
  await tick();

  expect(d.setChapter).toHaveBeenCalledTimes(2);
  expect(d.setChapter.mock.calls[0]![1]).toMatchObject({
    objectPath: expect.stringMatching(/^books\/book\/\.skoob-memory\//u),
    contentSha256: createHash("sha256").update(first).digest("hex"),
  });
  expect(d.setChapter.mock.calls[1]![1]).toMatchObject({
    objectPath: expect.stringMatching(/^books\/book\/\.skoob-memory\//u),
    contentSha256: createHash("sha256").update(second).digest("hex"),
  });
  expect(d.setChapter.mock.calls[0]![1].objectPath).not.toBe(d.setChapter.mock.calls[1]![1].objectPath);
  expect(d.ingestChapter).toHaveBeenCalledTimes(1);
  expect(d.deleteChapterChunks).toHaveBeenCalledTimes(1);
});

it("clears the graph source and RAG chunks for a deleted chapter tombstone", async () => {
  const snapshotStore = withSnapshots(memory());
  setBookPersistence(snapshotStore as never);
  const d = deps(); start(d);
  await getBookPersistence().putFile("book", "chapters/0001_a.md", "# 第1章 甲\n\n正文");
  await tick();
  d.setChapter.mockClear();
  d.ingestChapter.mockClear();
  snapshotStore.readFileSnapshot.mockClear();

  await getBookPersistence().deleteFile("book", "chapters/0001_a.md");
  await tick();

  expect(d.setChapter).not.toHaveBeenCalled();
  expect(d.clearChapterSource).toHaveBeenCalledWith("graph-1", 1);
  expect(d.ingestChapter).not.toHaveBeenCalled();
  expect(snapshotStore.readFileSnapshot).not.toHaveBeenCalled();
  expect(d.deleteChapterChunks).toHaveBeenCalledWith("book", 1);
});

it("finishes an in-flight graph update before clearing its subsequently deleted chapter", async () => {
  setBookPersistence(withSnapshots(memory()) as never);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let notifyStarted!: () => void;
  const started = new Promise<void>(resolve => { notifyStarted = resolve; });
  let graphSource = "";
  const d = {
    ...deps(),
    setChapter: vi.fn(async (_graph: string, chapter: { objectPath: string }) => {
      notifyStarted();
      await gate;
      graphSource = chapter.objectPath;
    }),
    clearChapterSource: vi.fn(async () => { graphSource = ""; }),
  };
  start(d);
  try {
    await getBookPersistence().putFile("book", "chapters/0001_a.md", "# 第一章\n\n保留的历史正文");
    await started;
    await getBookPersistence().deleteFile("book", "chapters/0001_a.md");
    await tick();
    release();
    await tick();
    expect(d.clearChapterSource).toHaveBeenCalledWith("graph-1", 1);
    expect(graphSource).toBe("");
  } finally {
    release();
    await tick();
  }
});

it("still removes deleted chapter RAG chunks when graph cleanup fails", async () => {
  setBookPersistence(withSnapshots(memory()) as never);
  const d = deps(); start(d);
  await getBookPersistence().putFile("book", "chapters/0001_a.md", "# 第一章\n\n旧正文");
  await tick();
  d.deleteChapterChunks.mockClear();
  d.clearChapterSource.mockRejectedValueOnce(new Error("graph unavailable"));
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await getBookPersistence().deleteFile("book", "chapters/0001_a.md");
    await tick();
    expect(d.deleteChapterChunks).toHaveBeenCalledWith("book", 1);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("graph unavailable"));
  } finally {
    warning.mockRestore();
  }
});

it.each(["# 第一章\n\n", "# 第一章"])("clears old graph and RAG content for a heading-only revision %j", async (heading) => {
  setBookPersistence(withSnapshots(memory()) as never);
  const d = deps(); start(d);
  await getBookPersistence().putFile("book", "chapters/0001_a.md", "# 第一章\n\n旧正文");
  await tick();
  d.deleteChapterChunks.mockClear();
  d.ingestChapter.mockClear();
  await getBookPersistence().putFile("book", "chapters/0001_a.md", heading);
  await tick();
  expect(d.clearChapterSource).toHaveBeenCalledWith("graph-1", 1);
  expect(d.deleteChapterChunks).toHaveBeenCalledWith("book", 1);
  expect(d.ingestChapter).not.toHaveBeenCalled();
});

it("syncs role cards to the graph and ignores unrelated files", async () => {
  const d = deps(); start(d);
  await getBookPersistence().putFile("book", "story/roles/主要角色/沈砚.md", "# 沈砚\n档案");
  await getBookPersistence().putFile("book", "story/current_state.md", "状态");
  await tick();
  expect(d.writeRoleProfile).toHaveBeenCalledWith("graph-1", { name: "沈砚", profile: "# 沈砚\n档案", tier: "major" });
  expect(d.ingestChapter).not.toHaveBeenCalled();
});

it("strips the chapter heading before indexing", () => {
  expect(chapterBody("# 第1章 标题\n\n正文第一段")).toBe("正文第一段");
});

it("resyncs every chapter and role of a book from the truth source on demand", async () => {
  const d = deps();
  await getBookPersistence().putFile("old", "chapters/0001_a.md", "# 第1章 甲\n\n旧书第一章");
  await getBookPersistence().putFile("old", "story/roles/次要角色/老周.md", "# 老周");
  const sync = start(d);
  expect(await sync.resyncBook("old")).toEqual({ chapters: 1, roles: 1, failed: 0 });
  expect(d.ingestChapter).toHaveBeenCalledWith("old", expect.objectContaining({ content: "旧书第一章" }));
  expect(d.writeRoleProfile).toHaveBeenCalledWith("graph-1", expect.objectContaining({ name: "老周", tier: "minor" }));
});

it("does not re-embed or re-extract when RAG already holds this body (no model cost)", async () => {
  const d = { ...deps(), chunksUpToDate: vi.fn(async () => true) };
  start(d);
  await getBookPersistence().putFile("book", "chapters/0002_b.md", "# 第2章 乙\n\n没改过的正文");
  await tick();
  expect(d.setChapter).toHaveBeenCalled();
  expect(d.chunksUpToDate).toHaveBeenCalledWith("book", 2, "# 第2章 乙\n\n没改过的正文", expect.any(String));
  expect(d.deleteChapterChunks).not.toHaveBeenCalled();
  expect(d.ingestChapter).not.toHaveBeenCalled();
});

it("keeps going when one chapter fails during resync and reports the failure", async () => {
  const d = { ...deps(), ingestChapter: vi.fn(async (_book: string, ch: { number: number }) => { if (ch.number === 1) throw new Error("fetch failed"); }) };
  await getBookPersistence().putFile("mix", "chapters/0001_a.md", "# 第1章 甲\n\n一");
  await getBookPersistence().putFile("mix", "chapters/0002_b.md", "# 第2章 乙\n\n二");
  const sync = start(d);
  expect(await sync.resyncBook("mix")).toEqual({ chapters: 1, roles: 0, failed: 1, firstError: "fetch failed" });
});


it("requires nonempty chunks with the exact body hash for production index reuse", () => {
  expect(chapterChunksMatchBody({ texts: ["body"], sha: "expected" }, "expected")).toBe(true);
  expect(chapterChunksMatchBody({ texts: [], sha: "expected" }, "expected")).toBe(false);
  expect(chapterChunksMatchBody({ texts: ["body"], sha: null }, "expected")).toBe(false);
  expect(chapterChunksMatchBody({ texts: ["body"], sha: "ch1" }, "expected")).toBe(false);
});
