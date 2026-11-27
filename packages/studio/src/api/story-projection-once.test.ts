import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getBookPersistence, setBookPersistence, __resetBookPersistence, readFoundationTruth } from "@skoob/core";
import { writeConfirmedOutputsToStory } from "./creation-loop-routes.js";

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
const root = "/tmp/projection-once";
const deps = { upsertAgents: vi.fn(async () => undefined), seedChapterPlan: vi.fn(async () => undefined), loadBookConfig: async () => null, getTianyanEngine: vi.fn() } as never;
const worldview = (attempt: number, frame: string) => ({ id: "worldview", type: "worldview", status: "confirmed", version: 1, attempt, output: { storyFrame: frame } });
const snapshot = (...steps: unknown[]) => ({ steps }) as never;

let book = "";
beforeEach(() => { book = `book-${crypto.randomUUID()}`; setBookPersistence(memory() as never); });
afterEach(() => __resetBookPersistence());

it("projects a step once; later author edits survive further advances", async () => {
  await writeConfirmedOutputsToStory(root, book, snapshot(worldview(1, "规律辨识的世界")), deps);
  expect(await getBookPersistence().readFile(book, "story/outline/story_frame.md")).toBe("规律辨识的世界");
  expect(await readFoundationTruth(book, "worldview")).toEqual({ storyFrame: "规律辨识的世界" });
  // 作者改名（改的是真相源文件）
  await getBookPersistence().putFile(book, "story/outline/story_frame.md", "错误的世界");
  // 流程再推进：同一步没重新生成，不能用快照覆盖回去
  await writeConfirmedOutputsToStory(root, book, snapshot(worldview(1, "规律辨识的世界")), deps);
  expect(await getBookPersistence().readFile(book, "story/outline/story_frame.md")).toBe("错误的世界");
});

it("a regenerated and reconfirmed step replaces the truth", async () => {
  await writeConfirmedOutputsToStory(root, book, snapshot(worldview(1, "第一版")), deps);
  await writeConfirmedOutputsToStory(root, book, snapshot(worldview(2, "重新生成的第二版")), deps);
  expect(await getBookPersistence().readFile(book, "story/outline/story_frame.md")).toBe("重新生成的第二版");
});

it("books projected before this change are not rewritten on the first run, but get the foundation JSON backfilled", async () => {
  await getBookPersistence().putFile(book, "story/outline/story_frame.md", "作者改过的世界");
  await writeConfirmedOutputsToStory(root, book, snapshot(worldview(1, "旧快照")), deps);
  expect(await getBookPersistence().readFile(book, "story/outline/story_frame.md")).toBe("作者改过的世界");
  expect(await readFoundationTruth(book, "worldview")).toEqual({ storyFrame: "旧快照" });
});
