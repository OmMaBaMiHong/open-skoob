import { afterEach, expect, it, vi } from "vitest";
import { bookFs } from "../state/book-fs.js";
import { collectWritingStyleSources, loadWritingHistory } from "../utils/writing-style-context.js";

afterEach(() => vi.restoreAllMocks());

it("only reads prior chapters in the requested book, in numerical order", async () => {
  vi.spyOn(bookFs, "readdir").mockResolvedValue(["0010-future.md","0004-current.md","index.md","0001-start.md","0003-third.md","0002-second.md"]);
  const read = vi.spyOn(bookFs, "readFile").mockImplementation(async path => String(path));
  const result = await loadWritingHistory("/books/my-book", 4, 2);
  expect(result.map(item => item.chapter)).toEqual([2,3]);
  expect(read.mock.calls.map(call => call[0])).toEqual(["/books/my-book/chapters/0002-second.md","/books/my-book/chapters/0003-third.md"]);
});

it("collects the guide without flattening history evidence into a second preparation block", async () => {
  const listing = vi.spyOn(bookFs, "readdir").mockResolvedValue(["0001-one.md","0002-two.md","0003-current.md"]);
  vi.spyOn(bookFs, "readFile").mockImplementation(async path => String(path).endsWith("style_guide.md")
    ? "# 文风\n克制对白。\n## 作者认可的示例\n这个留下。"
    : "");
  const result = await collectWritingStyleSources("/books/my-book", "zh");
  expect(result.find(item => item.source === "story/style_guide.md")?.excerpt).toContain("作者认可的示例");
  expect(result).toHaveLength(1);
  expect(listing).not.toHaveBeenCalled();
});

it("mounts the secondary inheritance files (examples and finale) alongside the guide", async () => {
  vi.spyOn(bookFs, "readFile").mockImplementation(async path => {
    if (String(path).endsWith("style_guide.md")) return "# 文风指南";
    if (String(path).endsWith("style_guide.examples.md")) return "<!-- skoob:source-style-examples -->\n# 母本表达例证";
    if (String(path).endsWith("source_finale.md")) return "<!-- skoob:source-finale -->\n# 母本终局状态卡";
    return "";
  });
  const result = await collectWritingStyleSources("/books/my-book", "zh");
  expect(result.map(item => item.source)).toEqual([
    "story/style_guide.md", "story/style_guide.examples.md", "story/source_finale.md",
  ]);
});

it("skips a chapter it cannot read instead of failing the whole draft", async () => {
  vi.spyOn(bookFs, "readdir").mockResolvedValue(["0001-one.md", "0002-two.md", "0003-three.md"]);
  vi.spyOn(bookFs, "readFile").mockImplementation(async path => {
    if (String(path).endsWith("0002-two.md")) throw new Error("storage unavailable");
    return String(path);
  });
  const result = await loadWritingHistory("/books/my-book", 4, 3);
  expect(result.map(item => item.chapter)).toEqual([1, 3]);
});
