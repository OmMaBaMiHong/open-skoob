import { createHash } from "node:crypto";
import type { Hono } from "hono";
import { getBookPersistence } from "@skoob/core";
import { queryStrict, readAnalysisFile, readSourceRow } from "@skoob/core/db";
import { TianwangNovelIndexStore } from "@skoob/tianwang";
import { identityOf } from "./auth-context.js";
import { DECONSTRUCTION_OWNER_SQL } from "./deconstruction-access.js";

/** Read exactly the indexed chapter, never a client-supplied file path. */
export async function readDeconstructionOriginal(slug: string, number: number) {
  const isSource = Boolean(await readSourceRow(slug));
  const read = (path: string) => isSource
    ? readAnalysisFile(slug, path)
    : getBookPersistence().readFile(slug, path);
  const raw = await read("story/index/tianwang-index.v2.json");
  if (raw === null) return null;
  const store = new TianwangNovelIndexStore("/unused", {
    readIndex: async () => raw,
    writeIndex: async () => { throw new Error("只读原文接口"); },
    readSource: async path => {
      const content = await read(path);
      if (content === null) throw new Error("本章原文暂时无法读取，请稍后重试。");
      return content;
    },
  });
  const index = await store.load();
  if (index.bookId !== slug) throw new Error("原文索引与当前书籍不一致。");
  const chapter = index.chapters.find(row => row.chapterNumber === number);
  if (!chapter) return null;
  const source = await store.readSource(chapter.sourcePath);
  const content = source.slice(chapter.startOffset, chapter.endOffset);
  if (createHash("sha256").update(content).digest("hex") !== chapter.contentSha256) {
    throw new Error("原文与拆书索引的版本不一致，暂不能用于对照校验。");
  }
  return { chapterNumber: number, title: chapter.title, content, sourceRevision: index.sourceRevision };
}

export function registerDeconstructionOriginalRoute(app: Hono) {
  app.get("/api/v1/deconstructions/:slug/chapters/:number/original", async c => {
    c.header("Cache-Control", "private, no-store");
    const { userId } = await identityOf(c);
    const slug = c.req.param("slug");
    const rows = userId ? await queryStrict(
      `SELECT bc.slug FROM book_catalog bc WHERE bc.slug=$2 AND (${DECONSTRUCTION_OWNER_SQL})`,
      [userId, slug],
    ) : [];
    if (!rows.length) return c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "资源不存在或无权访问。" } }, 404);
    const number = Number(c.req.param("number"));
    if (!/^\d+$/u.test(c.req.param("number")) || !Number.isSafeInteger(number) || number < 1) {
      return c.json({ error: { code: "INVALID_CHAPTER", message: "章节序号必须为正整数。" } }, 400);
    }
    const chapter = await readDeconstructionOriginal(slug, number);
    if (!chapter) return c.json({ error: { code: "CHAPTER_NOT_FOUND", message: "本章原文索引尚未就绪或章节不存在。" } }, 404);
    return c.json(chapter);
  });
}
