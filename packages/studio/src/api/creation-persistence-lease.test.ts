import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { chapterFileName, countChapterLength, resolveLengthCountingMode } from "@skoob/core";
import { __setS3ForTest, deleteBook, deleteChapterDraft, listChapters, loadChapterDraft, saveBook, upsertChapter } from "@skoob/core/db";
import { fakeS3 } from "../../../core/src/__tests__/helpers/fake-s3.js";
import { CreationCycleAgent } from "../../../core/src/agents/creation-cycle.js";
import { runChapterWritingSession } from "../../../core/src/agents/chapter-writing-session.js";
import { createBookFs } from "../../../core/src/state/book-fs.js";
import { __resetBookPersistence, setBookPersistence, type BookChapterRecord } from "../../../core/src/state/book-persistence.js";
import { StateManager } from "../../../core/src/state/manager.js";
import { createBookPersistence } from "./book-persistence-adapter.js";

vi.mock("../../../core/src/agents/chapter-writing-session.js", () => ({ runChapterWritingSession: vi.fn() }));
vi.mock("../../../core/src/agents/creation-settlement.js", () => ({ settleCreationChapter: vi.fn(async () => ({})) }));

afterEach(() => {
  __resetBookPersistence();
  __setS3ForTest(null);
  vi.clearAllMocks();
});

// Select only the chapter persistence closure. Adjacent host declarations may have unrelated dependencies.
const source = ts.createSourceFile("server.ts", readFileSync(new URL("./server.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
function findPersistChapter(node: ts.Node): ts.Expression | undefined {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "persistCycleChapter") {
    return node.initializer;
  }
  return ts.forEachChild(node, findPersistChapter);
}
const closure = findPersistChapter(source);
if (!closure) throw new Error("Could not find persistCycleChapter in the Studio host");
const code = ts.transpileModule(`(${closure.getText(source)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function fixture(realStorage = false) {
  const check = vi.fn(async () => undefined);
  const writeFile = vi.fn();
  const saveChapterIndex = vi.fn();
  const persistChapter = vi.fn(realStorage ? upsertChapter : async () => undefined);
  const fs = realStorage ? createBookFs() : { mkdir: vi.fn(), readdir: async () => [], rm: vi.fn(), writeFile };
  const run = runInNewContext(code, {
    state: realStorage ? new StateManager("/fixture") : { bookDir: () => "/books/test", loadChapterIndex: async () => [], saveChapterIndex },
    mkdir: fs.mkdir, readdir: fs.readdir, rm: fs.rm, writeFile: fs.writeFile,
    readFile: realStorage ? fs.readFile : vi.fn(), listChapters, upsertChapter: persistChapter,
    join, createHash, chapterFileName, countChapterLength, resolveLengthCountingMode, currentProjectLanguage: async () => "zh",
    deleteChapterDraft, backupManuscript: async () => undefined, root: "/fixture", console: { log: vi.fn() },
  }) as (params: { bookId: string; chapterNumber: number; content: string; assertActive?: () => Promise<void> }) => Promise<void>;
  return { run, writeFile, saveChapterIndex, persistChapter, check };
}

it("refuses the host persistence path when the workflow is already inactive", async () => {
  const f = fixture();
  f.check.mockRejectedValue(new Error("lease lost"));
  await expect(f.run({ bookId: "test", chapterNumber: 1, content: "# 测试\n正文", assertActive: f.check })).rejects.toThrow("lease lost");
  expect(f.writeFile).not.toHaveBeenCalled();
  expect(f.saveChapterIndex).not.toHaveBeenCalled();
});

function seedChapter(number: number, title: string, status: "approved" | "planned"): BookChapterRecord {
  const fileName = chapterFileName(number, title);
  const savedAt = "2026-09-01T00:00:00.000Z";
  return {
    meta: { number, title, fileName, status, wordCount: 0, createdAt: savedAt, updatedAt: savedAt, auditIssues: [], lengthWarnings: [] },
    objectPath: status === "approved" ? `chapters/${fileName}` : "",
    contentSha256: "",
  };
}

it.runIf(Boolean(process.env.SKOOB_DATABASE_URL)).each(["new", "rename", "rename-same-content", "planned", "author-edit", "first"])(
  "resumes a committed chapter after its metadata acknowledgement is lost (%s)", async mode => {
    const bookId = `finalize-${randomUUID()}`;
    const chapterNumber = mode.startsWith("rename") || mode === "first" ? 1 : 2;
    const generated = "# 新标题\n新正文";
    const path = `chapters/${chapterFileName(chapterNumber, "新标题")}`;
    const old = seedChapter(1, "旧标题", "approved");
    const store = createBookPersistence({ memorySources: true });
    __setS3ForTest(fakeS3() as never);
    await saveBook({ id: bookId, title: "收尾测试" }, randomUUID());
    try {
      if (mode !== "first") {
        await store.putFile(bookId, old.objectPath, mode === "rename-same-content" ? generated : "# 旧标题\n历史正文");
        await store.saveChapters(bookId, mode === "planned" ? [old, seedChapter(2, "待写章", "planned")] : [old]);
      }
      const before = await store.listChapters(bookId);
      setBookPersistence(store);
      const host = fixture(true);
      host.persistChapter.mockImplementationOnce(async (...args) => {
        await upsertChapter(...args);
        throw new Error("chapter metadata acknowledgement lost");
      });
      vi.mocked(runChapterWritingSession).mockResolvedValue({ content: generated, usage: { tokens: 100, costUsd: 0 } });
      const runAttempt = async (attempt: number) => {
        const writer = new CreationCycleAgent({ projectRoot: "/fixture", model: "fixture", client: {} as never });
        const result = await writer.writeChapter({
          input: { bookId, chapterNumber }, signal: new AbortController().signal, cyclePlan: { active_chapter: { title: "新标题" } },
          parentExecution: { workflowId: bookId, stepId: `chapter_write-${chapterNumber}`, attempt }, tianyanContext: "",
        });
        await host.run({ bookId, chapterNumber, content: result.content, assertActive: host.check });
      };

      await expect(runAttempt(1)).rejects.toThrow("chapter metadata acknowledgement lost");
      expect(await loadChapterDraft(bookId, chapterNumber)).toMatchObject({ content: generated, generationRevision: `${bookId}:initial` });
      expect(await store.readFile(bookId, path)).toBe(generated);
      const [partial] = await store.listChapters(bookId, chapterNumber);
      const hash = (text: string) => createHash("sha256").update(text).digest("hex");
      expect(partial).toMatchObject({ objectPath: path, contentSha256: hash(generated), meta: { number: chapterNumber, status: "approved", title: "新标题" } });

      const final = mode === "author-edit" ? "# 新标题\n作者刚保存的正文" : generated;
      if (mode === "author-edit") await store.putFile(bookId, path, final);
      await runAttempt(2);
      expect(runChapterWritingSession).toHaveBeenCalledOnce();
      expect(await store.readFile(bookId, path)).toBe(final);
      expect(await loadChapterDraft(bookId, chapterNumber)).toBeNull();
      const rows = await store.listChapters(bookId);
      const saved = rows.find(row => row.meta.number === chapterNumber)!;
      expect(saved).toMatchObject({ objectPath: path, contentSha256: hash(final), meta: {
        createdAt: partial.meta.createdAt, wordCount: countChapterLength(final, resolveLengthCountingMode("zh")),
      } });
      expect(await new StateManager("/fixture").loadChapterIndex(bookId)).toEqual(rows.map(row => row.meta));
      if (mode.startsWith("rename")) expect(await store.readFile(bookId, old.objectPath)).toBeNull();
      if (chapterNumber === 2) expect(rows[0]).toEqual(before[0]);
    } finally {
      await deleteChapterDraft(bookId, chapterNumber);
      await deleteBook(bookId);
    }
  },
);

it("rechecks after the body write and cannot update the index after cancellation", async () => {
  const f = fixture();
  let active = true;
  f.check.mockImplementation(async () => { if (!active) throw new Error("cancelled"); });
  f.writeFile.mockImplementation(async () => { active = false; });
  await expect(f.run({ bookId: "test", chapterNumber: 1, content: "# 测试\n正文", assertActive: f.check })).rejects.toThrow("cancelled");
  expect(f.writeFile).toHaveBeenCalledOnce();
  expect(f.persistChapter).not.toHaveBeenCalled();
});
