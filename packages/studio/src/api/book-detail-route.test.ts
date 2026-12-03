import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { registerBookDetailRoute } from "./book-detail-route.js";

const sources = vi.hoisted(() => ({
  chapters: vi.fn(), file: vi.fn(), directory: vi.fn(), readFile: vi.fn(),
  assets: vi.fn(), sessions: vi.fn(async () => [{ sessionId: "saved" }]),
}));
vi.mock("@skoob/core", () => ({
  listBookSessions: sources.sessions, readdir: sources.directory, readFile: sources.readFile,
  chapterFileName: (num: number, title: string) => `${String(num).padStart(4, "0")}_${title}.md`,
  getBookPersistence: () => ({ listChapters: sources.chapters, readFile: sources.file }),
}));
vi.mock("@skoob/core/db", () => ({ readBookWorkbenchAssets: sources.assets }));
vi.mock("./auth-context.js", () => ({ identityOf: async () => ({ userId: "owner" }) }));

it("reads the selected asset fields without materializing the book and preserves the full detail response", async () => {
  const app = new Hono();
  const config = { id: "book", creationLoop: { loopId: "loop" } };
  const state = {
    bookDir: () => "/book",
    loadBookConfig: vi.fn(async () => config as never),
    loadChapterIndex: vi.fn(async () => [{ number: 8 }] as never),
    getNextChapterNumber: vi.fn(async () => 9),
  };
  const deps = {
    root: "/project", state,
    workflowSnapshot: vi.fn(async () => ({ steps: [{ id: "chapter_write-8" }] }) as never),
    listBookTruthFiles: vi.fn(async () => [{ name: "角色" }]),
    loadBookTianyanSummary: vi.fn(async () => ({ graphId: "graph" })),
  };
  registerBookDetailRoute(app, deps);
  sources.assets.mockResolvedValueOnce({ styleAssetIds: ["style"] }).mockResolvedValueOnce(null);
  expect(await (await app.request("/api/v1/books/book?view=workbench-assets")).json()).toEqual({ styleAssetIds: ["style"] });
  expect((await app.request("/api/v1/books/missing?view=workbench-assets")).status).toBe(404);
  for (const source of [state.loadBookConfig, state.loadChapterIndex, state.getNextChapterNumber, deps.workflowSnapshot, deps.listBookTruthFiles, deps.loadBookTianyanSummary, sources.sessions]) {
    expect(source).not.toHaveBeenCalled();
  }
  expect(await (await app.request("/api/v1/books/book")).json()).toEqual({
    book: { id: "book", creationLoop: { loopId: "loop", snapshot: { steps: [{ id: "chapter_write-8" }] } } },
    chapters: [{ number: 8 }], nextChapter: 9, truth: [{ name: "角色" }], tianyan: { graphId: "graph" }, sessions: [{ sessionId: "saved" }],
  });
  expect(deps.loadBookTianyanSummary).toHaveBeenCalledWith("/book", "book", "owner");
  expect(config.creationLoop).toEqual({ loopId: "loop" });
});

it("reads one saved chapter directly and resolves old filenames when the index has no usable path", async () => {
  const app = new Hono();
  const state = { bookDir: () => "/book", loadChapterIndex: vi.fn(async () => []) };
  registerBookDetailRoute(app, { state } as never);
  const meta = { number: 1, title: "第一章", summary: "索引摘要", status: "approved", wordCount: 120, updatedAt: "now" };
  sources.chapters.mockResolvedValue([{ meta, objectPath: "chapters/0001_saved.md" }]);
  sources.file.mockResolvedValueOnce("已保存正文");
  const read = async () => (await app.request("/api/v1/books/book/chapters/1")).json();
  expect(await read()).toMatchObject({ filename: "0001_saved.md", content: "已保存正文", summary: "索引摘要", status: "approved", wordCount: 120 });
  expect(sources.chapters).toHaveBeenCalledWith("book", 1);
  expect(sources.directory).not.toHaveBeenCalled();
  expect(state.loadChapterIndex).not.toHaveBeenCalled();
  sources.chapters.mockResolvedValue([{ meta, objectPath: "" }]);
  sources.file.mockResolvedValue(null);
  sources.directory.mockResolvedValueOnce(["0001_old.md"]);
  sources.readFile.mockResolvedValueOnce("旧书原稿");
  expect(await read()).toMatchObject({ filename: "0001_old.md", content: "旧书原稿" });
  sources.directory.mockResolvedValueOnce([]);
  expect(await read()).toEqual({ chapterNumber: 1, filename: null, content: null, summary: "索引摘要", hook: null });
});
