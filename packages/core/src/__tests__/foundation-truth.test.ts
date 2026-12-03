import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { __resetBookPersistence, getBookPersistence, onBookFileChanged, setBookPersistence } from "../state/book-persistence.js";
import { overlayFoundationTruth, readFoundationTruth, writeFoundationTruth } from "../creation-loop/foundation-truth.js";

function memory() {
  const files = new Map<string, string>();
  return {
    files,
    async saveBook() {}, async loadBook() { return null; }, async listBooks() { return []; }, async deleteBook() {},
    async listChapters() { return []; }, async saveChapters() {},
    async putFile(bookId: string, rel: string, content: string) { files.set(`${bookId}/${rel}`, content); },
    async readFile(bookId: string, rel: string) { return files.get(`${bookId}/${rel}`) ?? null; },
    async listFiles(bookId: string) { return [...files.keys()].filter(k => k.startsWith(`${bookId}/`)).map(k => k.slice(bookId.length + 1)); },
    async deleteFile(bookId: string, rel: string) { files.delete(`${bookId}/${rel}`); },
  };
}

beforeEach(() => setBookPersistence(memory() as never));
afterEach(() => __resetBookPersistence());

it("uses the current book title for display and future steps without changing stored outputs", async () => {
  const persistence = memory();
  persistence.loadBook = async () => ({ title: "新书名" }) as never;
  setBookPersistence(persistence as never);
  const steps = [
    { id: "intent", type: "intent", status: "confirmed", output: { intent: { title: "旧书名", instruction: "原约束" } } },
    { id: "title_synopsis", type: "title_synopsis", status: "awaiting_review", output: { title: "旧书名", synopsis: "原简介" } },
    { id: "chapter_write-1", type: "chapter_write", status: "confirmed", output: { title: "第一章", content: "正文" } },
  ];
  const before = structuredClone(steps);
  const out = await overlayFoundationTruth("renamed", steps);
  expect(out[0]!.output).toEqual({ intent: { title: "新书名", instruction: "原约束" } });
  expect(out[1]!.output).toEqual({ title: "新书名", synopsis: "原简介" });
  expect(out[2]).toEqual(steps[2]);
  expect(steps).toEqual(before);
  expect(persistence.files.size).toBe(0);
});

it("emits a change event for every write and delete through the persistence layer", async () => {
  const seen: string[] = [];
  const stop = onBookFileChanged((e) => seen.push(`${e.change}:${e.bookId}/${e.relPath}`));
  await getBookPersistence().putFile("b", "chapters/0001_x.md", "正文");
  await getBookPersistence().deleteFile("b", "chapters/0001_x.md");
  stop();
  expect(seen).toEqual(["put:b/chapters/0001_x.md", "delete:b/chapters/0001_x.md"]);
});

it("generation and display read foundation settings from the truth source, falling back to the snapshot", async () => {
  const steps = [
    { id: "worldview", type: "worldview", status: "confirmed", output: { coreConflict: "旧快照：规律辨识" } },
    { id: "outline", type: "outline", status: "confirmed", output: { storyOverview: "快照大纲" } },
    { id: "chapter_write-1", type: "chapter_write", status: "confirmed", output: { content: "正文" } },
  ];
  await writeFoundationTruth("b", "worldview", { coreConflict: "真相源：错误" });
  const out = await overlayFoundationTruth("b", steps);
  expect(out[0]!.output).toEqual({ coreConflict: "真相源：错误" });
  expect(out[1]!.output).toEqual({ storyOverview: "快照大纲" });
  expect(out[2]!.output).toEqual({ content: "正文" });
});

it("an edit to the truth file (e.g. rename tool) takes effect immediately despite the cache", async () => {
  await writeFoundationTruth("b", "outline", { storyOverview: "规律辨识" });
  expect(await readFoundationTruth("b", "outline")).toEqual({ storyOverview: "规律辨识" });
  await getBookPersistence().putFile("b", "story/foundation/outline.json", JSON.stringify({ storyOverview: "错误" }));
  expect(await readFoundationTruth("b", "outline")).toEqual({ storyOverview: "错误" });
  vi.restoreAllMocks();
});

it("shares a cycle read and discards both cached views on edit without exposing the historical catalog", async () => {
  const bookId = "edited-cycle", id = "chapter_plan-10";
  const source = { chapters: [{ title: "旧章纲" }], volumePlan: { cycles: [] }, catalog: [{ id: "first-volume" }] };
  await writeFoundationTruth(bookId, id, source);
  const read = vi.spyOn(getBookPersistence(), "readFile");
  const step = { id, type: "chapter_plan", status: "confirmed", output: source };
  try {
    const [a, b] = await Promise.all([readFoundationTruth(bookId, id, "cycle"), readFoundationTruth(bookId, id, "cycle")]);
    expect(a).toBe(b);
    expect(a).toEqual({ chapters: source.chapters });
    expect(read).toHaveBeenCalledTimes(1);
    expect((await overlayFoundationTruth(bookId, [step], "workbench"))[0]?.output).toEqual({ chapters: source.chapters, volumePlan: source.volumePlan });
    const edited = { ...source, chapters: [{ title: "作者新章纲" }] };
    await writeFoundationTruth(bookId, id, edited);
    expect(await readFoundationTruth(bookId, id, "cycle")).toEqual({ chapters: edited.chapters });
    expect(await readFoundationTruth(bookId, id)).toEqual(edited);
  } finally { read.mockRestore(); }
});
