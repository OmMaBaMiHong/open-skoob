import { createHash } from "node:crypto";
import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { createTianwangNovelIndex } from "@skoob/tianwang";
import { registerDeconstructionOriginalRoute } from "./deconstruction-original.js";

const db = vi.hoisted(() => ({ query: vi.fn(), read: vi.fn(), source: vi.fn(), bookRead: vi.fn(), identity: vi.fn() }));
vi.mock("@skoob/core/db", () => ({ queryStrict: db.query, readAnalysisFile: db.read, readSourceRow: db.source }));
vi.mock("@skoob/core", () => ({ getBookPersistence: () => ({ readFile: db.bookRead }) }));
vi.mock("./auth-context.js", () => ({ identityOf: db.identity }));
const text = "第一段。\n\n第二段 <script>不执行</script>。";
let index: ReturnType<typeof createTianwangNovelIndex>;
const app = new Hono();
app.onError((error, c) => c.json({ error: error.message }, 500));
registerDeconstructionOriginalRoute(app);
const url = "/api/v1/deconstructions/mine/chapters/1/original";

beforeEach(() => {
  vi.clearAllMocks();
  db.identity.mockResolvedValue({ userId: "owner" });
  db.query.mockResolvedValue([{ slug: "mine" }]);
  db.source.mockResolvedValue({ sourceId: "mine" });
  index = createTianwangNovelIndex({ bookId: "mine", title: "测试书", pages: [{
    page: 1, kind: "chapter", chapterNumber: 1, title: "原章名", sourcePath: "chapters/1.md",
    startOffset: 3, endOffset: 3 + text.length, content: text,
  }] });
  db.read.mockImplementation(async (_slug, path) => path.endsWith(".json") ? JSON.stringify(index) : `前缀\n${text}\n其他章`);
});

it("returns the complete indexed text only, preserving paragraphs without requiring analysis", async () => {
  const response = await app.request(url);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toMatchObject({ content: text, title: "原章名", chapterNumber: 1, sourceRevision: index.sourceRevision });
  expect(db.query.mock.calls[0]?.[1]).toEqual(["owner", "mine"]);
  expect(db.read.mock.calls).toHaveLength(2);
});

it("rejects another account and anonymous users before reading source storage", async () => {
  db.query.mockResolvedValue([]);
  expect((await app.request(url)).status).toBe(404);
  db.identity.mockResolvedValue({ userId: null });
  expect((await app.request(url)).status).toBe(404);
  expect(db.read).not.toHaveBeenCalled();
  expect(db.source).not.toHaveBeenCalled();
});

it("rejects invalid chapter numbers and reports absent chapters or indexes", async () => {
  for (const number of ["0", "1.5", "-1", "1e2"]) {
    expect((await app.request(url.replace("/1/", `/${number}/`))).status).toBe(400);
  }
  expect((await app.request(url.replace("/1/", "/2/"))).status).toBe(404);
  db.read.mockResolvedValue(null);
  expect((await app.request(url)).status).toBe(404);
});

it("does not present changed text, wrong-book indexes or unsafe paths as matching evidence", async () => {
  index.chapters[0]!.contentSha256 = createHash("sha256").update("changed").digest("hex");
  expect((await (await app.request(url)).json()).error).toContain("版本不一致");
  index.bookId = "another";
  expect((await (await app.request(url)).json()).error).toContain("当前书籍不一致");
  index.bookId = "mine";
  index.chapters[0]!.sourcePath = "../other.md";
  expect((await app.request(url)).status).toBe(500);
});

it("supports book-backed deconstruction using its existing persistence", async () => {
  db.source.mockResolvedValue(null);
  db.bookRead.mockImplementation(db.read.getMockImplementation()!);
  expect((await app.request(url)).status).toBe(200);
  expect(db.read).not.toHaveBeenCalled();
  expect(db.bookRead).toHaveBeenCalledWith("mine", "chapters/1.md");
});
