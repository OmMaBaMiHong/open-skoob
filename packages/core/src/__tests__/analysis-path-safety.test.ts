import { expect, it } from "vitest";
import { assertSafeRelativePath, chapterFileName } from "../utils/chapter-file.js";
const assertAnalysisPath = (p: string) => assertSafeRelativePath(p, "analysis-book 路径");

it("章节标题带省略号的文件名是合法路径，真正的穿越仍然拦下", () => {
  for (const ok of ["chapters/0170_第170章-不借，滚....md", "chapters/0001_...开端.md", "index.json", "volumes/v1..v2.md"]) {
    expect(() => assertAnalysisPath(ok), ok).not.toThrow();
  }
  for (const bad of ["../secret.md", "chapters/../../x.md", "/etc/passwd", "chapters/./x.md", "chapters//x.md", "chapters\\..\\x.md", ""]) {
    expect(() => assertAnalysisPath(bad), bad).toThrow("路径不安全");
  }
});

it("章节文件名只有一个规则：省略号、空白、非法字符都清洗掉，结果永远是安全路径", () => {
  expect(chapterFileName(170, "第170章 不借，滚....")).toBe("0170_第170章-不借，滚-.md");
  expect(chapterFileName(3, "a/b:c*?")).toBe("0003_a-b-c--.md");
  expect(chapterFileName(1, "   ")).toBe("0001_chapter.md");
  for (const title of ["不借，滚....", "..", "../x", "第1章 ……"]) expect(() => assertAnalysisPath(`chapters/${chapterFileName(1, title)}`)).not.toThrow();
});
