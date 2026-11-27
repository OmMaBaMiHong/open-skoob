import { readFile } from "node:fs/promises";
import { ScriptTarget, transpileModule } from "typescript";
import { expect, it, vi } from "vitest";
import * as create from "./book-create.js";

const sourcePath = new URL("./server.ts", import.meta.url);
async function confirmExistingBook(input: { targetChapters?: number; chapterWordCount?: number }, persistError?: Error) {
  const original = { id: "same-book", title: "已改书名", targetChapters: 500, chapterWordCount: 2000,
    referenceBookIds: ["own-source"], creationLoop: { loopId: "same-workflow", status: "pending" }, createdAt: "earlier" };
  let saved = { ...original };
  const write = vi.fn(async (_id: string, patch: object) => { if (persistError) throw persistError; saved = { ...saved, ...patch }; });
  const state = { loadBookConfig: async () => saved, saveBookConfig: write };
  const server = await readFile(sourcePath, "utf8");
  const start = server.indexOf("// 落盘书骨架(book.json + chapters/index.json):七步模式");
  const end = server.indexOf("if (!retryFromError && creationPromptRefs.length)", start);
  if (start < 0 || end < 0) throw new Error("Production book-confirmation persistence block was not found");
  const js = transpileModule(`return (async()=>{${server.slice(start, end)} })();`, { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
  const shared = create as typeof create & { studioBookLengthPatch?: (input: object) => object };
  await new Function("state", "pendingBookId", "createBook", "buildStudioBookConfig", "normalizeBookCreationMode", "reqCreationMode", "mkdir", "join", "updateBookFieldStrict", "studioBookLengthPatch", js)(
    state, original.id, input, create.buildStudioBookConfig, create.normalizeBookCreationMode, "guided", vi.fn(), vi.fn(), write, shared.studioBookLengthPatch,
  );
  return { original, saved, write };
}

it("writes the confirmed 30 chapter target over the precreated 500 chapter skeleton", async () => {
  const result = await confirmExistingBook({ targetChapters: 30, chapterWordCount: 2000 });
  expect(result.saved.targetChapters).toBe(30);
  expect(result.saved.chapterWordCount).toBe(2000);
  expect(result.saved.creationLoop).toEqual(result.original.creationLoop);
  expect(result.saved.referenceBookIds).toEqual(result.original.referenceBookIds);
  expect(result.saved.id).toBe(result.original.id);
  expect(result.saved.createdAt).toBe(result.original.createdAt);
});
it("lets the author override the chapter requirement without resetting other saved length choices", async () => {
  const result = await confirmExistingBook({ chapterWordCount: 3000 });
  expect(result.saved.chapterWordCount).toBe(3000);
  expect(result.saved.targetChapters).toBe(500);
});
it("preserves existing length when the confirmation omits it", async () => {
  const result = await confirmExistingBook({});
  expect(result.saved).toEqual(result.original);
  expect(result.write).not.toHaveBeenCalled();
});
it("does not swallow a failure to persist confirmed author requirements", async () => {
  await expect(confirmExistingBook({ targetChapters: 30 }, new Error("author configuration storage unavailable")))
    .rejects.toThrow("author configuration storage unavailable");
});
