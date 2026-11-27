import { expect, it } from "vitest";
import { publicationBody } from "../utils/publication-body.js";
import { ingestTianwangSource } from "../tianwang/source-library/ingest.js";

it("ingests classical 回 headings as their original chapters instead of arbitrary length fragments", async () => {
  const source = "*** START OF THE PROJECT GUTENBERG EBOOK 书 ***\n第一回 开端\n" + "故事。".repeat(1000)
    + "\n第二回 结局\n" + "结局。".repeat(1000) + "\n*** END OF THE PROJECT GUTENBERG EBOOK 书 ***\n" + "License\n".repeat(4000);
  const result = await ingestTianwangSource({ sourceId: "classical", title: "书", author: "作者", originalPath: "书.txt", readOriginal: async () => Buffer.from(source),
    writer: { putOriginal: async () => {}, putCanonical: async () => {}, putAnalysisFile: async () => {}, register: async () => {} } });
  expect(result.chapters.map(chapter => chapter.title)).toEqual(["第一回 开端", "第二回 结局"]);
});

it("recognizes paired Gutenberg edition markers with CRLF and keeps the entire literary body", () => {
  const body = "第一回\r\n开始。\r\n第二十回\r\n结尾。";
  expect(publicationBody(`metadata\r\n*** START OF THIS PROJECT GUTENBERG EBOOK A ***\r\n${body}\r\n*** END OF THIS PROJECT GUTENBERG EBOOK A ***\r\nlicense`)).toBe(body);
});

it("does not trim unmarked text, ordinary publisher mentions or an incomplete wrapper", () => {
  for (const text of ["正文提到 Project Gutenberg，故事继续。", "*** START OF THE PROJECT GUTENBERG EBOOK A ***\n正文", "正文\n*** END OF THE PROJECT GUTENBERG EBOOK A ***"]) {
    expect(publicationBody(text)).toBe(text);
  }
});
