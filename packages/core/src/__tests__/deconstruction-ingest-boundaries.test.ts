import type { S3Client } from "@aws-sdk/client-s3";
import { putAnalysisFile } from "../db/tianwang-source-store.js";
import { __setS3ForTest } from "../db/source-store.js";
import { expect, it } from "vitest";
import { segmentDocument } from "../agent/general/document-parser.js";
import { ingestTianwangSource } from "../tianwang/source-library/ingest.js";
it("rejects a prose paragraph prefixed with a chapter number and preserves code-point spans", () => {
  const text = "第一章 灵魂的惊悸\n正文🌙\n第一章" + "墨犁是一名强大的武者。".repeat(12) + "\n第二章 魔神雕像\n下章正文\n";
  const parts = segmentDocument(text);
  expect(parts).toHaveLength(2);
  expect(parts.map(p => Array.from(text).slice(p.start, p.end).join("")).join("")).toBe(text);
});
it("keeps UTF-8 storage filenames bounded even with long Chinese headings", async () => {
  const paths: string[] = [];
  const source = "第一章 " + "墨".repeat(110) + "\n正文\n第二章 后续\n后续正文\n";
  await ingestTianwangSource({ sourceId: "unicode-source", title: "测试", author: "测试", originalPath: "test.txt", readOriginal: async () => Buffer.from(source),
    writer: { putOriginal: async () => {}, putCanonical: async () => {}, register: async () => {}, putAnalysisFile: async path => { paths.push(path); } } });
  expect(paths.filter(p => p.endsWith(".md")).every(p => Buffer.byteLength(p.split("/").at(-1)!) <= 255)).toBe(true);
});

it("does not generate traversal-like dot sequences from title punctuation", async () => {
  const paths: string[] = [];
  __setS3ForTest({ send: async (command: { input: { Key: string } }) => { paths.push(command.input.Key); } } as unknown as S3Client);
  try {
    await ingestTianwangSource({ sourceId: "punctuation-source", title: "测试", author: "测试", originalPath: "test.txt", readOriginal: async () => Buffer.from("第一章 深夜1点求票.\n正文\n第二章 回来..了\n正文"),
      writer: { putOriginal: async () => {}, putCanonical: async () => {}, register: async () => {},
        putAnalysisFile: (path, text) => putAnalysisFile("punctuation-source", path, text) } });
    expect(paths.filter(p => p.includes("/chapters/") && p.endsWith(".md"))).toHaveLength(2);
  } finally { __setS3ForTest(null); }
});
