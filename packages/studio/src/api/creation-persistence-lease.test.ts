import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import ts from "typescript";
import { applyChapterFinalization, createChapterCheckpoints, isChapterCommitConflict, planChapterFinalization } from "../../../core/src/creation-loop/chapter-checkpoints.js";
import { __resetBookPersistence, getBookPersistence, setBookPersistence, type BookChapterRecord } from "../../../core/src/state/book-persistence.js";
import { StateManager } from "../../../core/src/state/manager.js";
import { createBookFs } from "../../../core/src/state/book-fs.js";
import { __setS3ForTest, saveBook, deleteBook } from "@skoob/core/db";
import { fakeS3 } from "../../../core/src/__tests__/helpers/fake-s3.js";
import { createBookPersistence } from "./book-persistence-adapter.js";

afterEach(() => { __resetBookPersistence(); __setS3ForTest(null); });

// Execute the actual host closure with bounded storage ports, without starting the server.
function fixture(realStorage = false) {
  const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
  const start = source.indexOf("  const persistCycleChapter = async");
  const end = source.indexOf("  // 结算师:", start);
  const code = ts.transpileModule(`${source.slice(start, end)}\nglobalThis.run = persistCycleChapter;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const writeFile = vi.fn(), saveChapterIndex = vi.fn(), check = vi.fn(async () => undefined);
  const sandbox: Record<string, unknown> = {
    state: { bookDir: () => "/books/test", loadChapterIndex: async () => [], saveChapterIndex },
    join: (...parts: string[]) => parts.join("/"), mkdir: vi.fn(), readdir: async () => [], rm: vi.fn(), writeFile,
    chapterFileName: (number: number, title: string) => `${String(number).padStart(4, "0")}_${title}.md`, backupManuscript: async () => undefined, root: "/fixture", console: { log: vi.fn() },
    planChapterFinalization, applyChapterFinalization, isChapterCommitConflict,
  };
  if (realStorage) {
    const state = new StateManager("/fixture");
    const fs = createBookFs();
    Object.assign(sandbox, { state, mkdir: fs.mkdir, readdir: fs.readdir, rm: fs.rm, writeFile: fs.writeFile });
  }
  runInNewContext(code, sandbox);
  return { run: sandbox.run as (params: unknown) => Promise<void>, writeFile, saveChapterIndex, check };
}
it("refuses the host persistence path when the workflow is already inactive", async () => {
  const f = fixture(); f.check.mockRejectedValue(new Error("lease lost"));
  await expect(f.run({ bookId: "test", chapterNumber: 1, content: "# 测试\n正文", assertActive: f.check })).rejects.toThrow("lease lost");
  expect(f.writeFile).not.toHaveBeenCalled(); expect(f.saveChapterIndex).not.toHaveBeenCalled();
});

it.runIf(Boolean(process.env.SKOOB_DATABASE_URL)).each(["new", "rename", "rename-same-content", "draft-empty-fields", "external-edit"])("replays the actual PG source-backed %s chapter index after a failed JSON materialization", async mode => {
  const bookId = `finalize-${randomUUID()}`;
  __setS3ForTest(fakeS3() as never);
  await saveBook({ id: bookId, title: "收尾测试" }, randomUUID());
  const store = createBookPersistence({ memorySources: true });
  const oldPath = "chapters/0001_旧标题.md";
  await store.putFile(bookId, oldPath, mode === "rename-same-content" ? "# 新标题\n新正文" : "# 旧标题\n历史正文");
  await store.saveChapters(bookId, [{ meta: { number: 1, title: "旧标题", status: "confirmed", createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z", fileName: "0001_旧标题.md" } as never, objectPath: oldPath, contentSha256: "" }]);
  const confirmed = await store.listChapters(bookId);
  if (mode === "rename-same-content") {
    expect(confirmed[0].objectPath).toBe(oldPath);
    expect(confirmed[0].contentSha256).toBe(createHash("sha256").update("# 新标题\n新正文").digest("hex"));
  }
  if (mode === "draft-empty-fields") await store.saveChapters(bookId, [...confirmed, {
    meta: { number: 2, title: "待写章", status: "draft", createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z", fileName: "0002_待写章.md" } as never,
    objectPath: "", contentSha256: "",
  }]);
  let fail = true;
  const put = vi.fn(async (id: string, path: string, content: string) => {
    if (path === "chapters/index.json" && fail) { fail = false; throw new Error("JSON finalization failed"); }
    await store.putFile(id, path, content);
  });
  const saveRows = vi.fn(store.saveChapters);
  setBookPersistence({ ...store, putFile: put, saveChapters: saveRows });
  const chapterNumber = mode.startsWith("rename") ? 1 : 2;
  const options = { bookId, workflowId: `wf-${bookId}`, stepId: `chapter_write-${chapterNumber}`, chapterNumber, generationRevision: "initial", attempt: 1, signal: new AbortController().signal };
  const first = createChapterCheckpoints(options);
  const f = fixture(true);
  try {
    await expect(f.run({ bookId, chapterNumber, content: "# 新标题\n新正文", checkpoints: first })).rejects.toThrow("JSON finalization failed");
    const plan = await first.readCompleted<{ chapters: { content: BookChapterRecord[] } }>("studio-finalization-plan");
    expect(plan!.chapters.content.find(row => row.meta.number === chapterNumber)).toMatchObject({
      objectPath: `chapters/${String(chapterNumber).padStart(4, "0")}_新标题.md`,
      contentSha256: createHash("sha256").update("# 新标题\n新正文").digest("hex"),
    });
    expect(await store.listChapters(bookId)).toEqual(plan!.chapters.content);
    if (mode === "external-edit") {
      const path = "chapters/0002_新标题.md";
      await store.putFile(bookId, path, "作者刚保存的正文");
      const edited = await store.listChapters(bookId);
      await expect(f.run({ bookId, chapterNumber, content: "# 新标题\n新正文", checkpoints: createChapterCheckpoints({ ...options, attempt: 2 }) })).rejects.toThrow("conflict");
      expect(await store.readFile(bookId, path)).toBe("作者刚保存的正文");
      expect(await store.listChapters(bookId)).toEqual(edited);
      expect(saveRows).toHaveBeenCalledOnce();
      return;
    }
    await f.run({ bookId, chapterNumber, content: "# 新标题\n新正文", checkpoints: createChapterCheckpoints({ ...options, attempt: 2 }) });
    expect(await store.listChapters(bookId)).toEqual(plan!.chapters.content);
    expect(saveRows).toHaveBeenCalledOnce();
    if (!mode.startsWith("rename")) expect((await store.listChapters(bookId))[0]).toEqual(confirmed[0]);
    else expect(await store.readFile(bookId, oldPath)).toBeNull();
  } finally { await deleteBook(bookId); }
});

it("freezes host chapter metadata before a partial index failure and replays the same target on resume", async () => {
  __resetBookPersistence();
  const store = getBookPersistence();
  let fail = true;
  const body = vi.fn(store.putFile), directory = vi.fn(store.saveChapters);
  setBookPersistence(Object.assign(Object.create(store), {
    saveChapters: directory,
    async putFile(book: string, path: string, text: string) {
      if (path === "chapters/index.json" && fail) { fail = false; throw new Error("index materialization failed"); }
      await body(book, path, text);
    },
  }));
  const f = fixture(true);
  const options = { bookId: "test", workflowId: "wf", stepId: "chapter_write-1", chapterNumber: 1, generationRevision: "wf:initial", attempt: 1, signal: new AbortController().signal };
  const generate = vi.fn(async () => "# 测试\n正文");
  const first = createChapterCheckpoints(options);
  const prose = (await first.stage("writer", { fixed: true }, generate)).value;
  await expect(f.run({ bookId: "test", chapterNumber: 1, content: prose, assertActive: f.check, checkpoints: first })).rejects.toThrow("index materialization failed");
  const plan = await first.readCompleted<{ chapters: { content: BookChapterRecord[] } }>("studio-finalization-plan");
  expect(await getBookPersistence().listChapters("test")).toEqual(plan!.chapters.content);
  const resumed = createChapterCheckpoints({ ...options, attempt: 2 });
  const restored = (await resumed.stage("writer", { fixed: true }, generate)).value;
  await f.run({ bookId: "test", chapterNumber: 1, content: restored, assertActive: f.check, checkpoints: resumed });
  expect(generate).toHaveBeenCalledOnce();
  expect(await getBookPersistence().listChapters("test")).toEqual(plan!.chapters.content);
  expect(JSON.parse((await getBookPersistence().readFile("test", "chapters/index.json"))!)).toEqual(plan!.chapters.content.map(row => row.meta));
  expect(body.mock.calls.filter(([, path]) => path === "chapters/0001_测试.md")).toHaveLength(1);
  expect(directory).toHaveBeenCalledOnce();
});
it("rechecks after the body write and cannot update the index after cancellation", async () => {
  const f = fixture(); let active = true;
  f.check.mockImplementation(async () => { if (!active) throw new Error("cancelled"); });
  f.writeFile.mockImplementation(async () => { active = false; });
  await expect(f.run({ bookId: "test", chapterNumber: 1, content: "# 测试\n正文", assertActive: f.check })).rejects.toThrow("cancelled");
  expect(f.writeFile).toHaveBeenCalledOnce(); expect(f.saveChapterIndex).not.toHaveBeenCalled();
});
