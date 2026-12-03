/**
 * 书的持久化：PG（元数据 + 章节索引）+ 对象存储（正文与设定文档）。
 *
 * core 的主 barrel 不能 import `db/`（会把 pg 驱动拉进每一个
 * `import "@skoob/core"`），所以真实现在这层边界上注入。
 * 与 play-graph / 母本那两处同一套做法。
 */
import {
  saveBook, readBook, listBookRows, deleteBook,
  listChapters, replaceChapters,
  putBookFile, readBookFile, listBookFiles, deleteBookFile,
  putBookFileBytes, readBookFileBytes, readBookFileSnapshot,
  ensureBookExpertTeamAsset,
} from "@skoob/core/db";
import type { BookPersistence } from "@skoob/core";
import { currentIdentity } from "./auth-context.js";

/** The option admits new source-backed books; existing PG authority survives restart. */
export function createBookPersistence(options: { memorySources?: boolean } = {}): BookPersistence {
  return {
    async saveBook(config) {
      /*
       * 建书时把主人记上（COALESCE：只在第一次生效，之后任何一次保存都不改）。
       * 身份走异步链路——建书总是从一次请求开始的，后台流水线也在那条链上。
       */
      await saveBook(config as unknown as Record<string, unknown>, currentIdentity().userId);
      // 作品专家团资产化（幂等）：书一经落库就是资产，成员数随名册增长刷新。
      const bookId = String(config.id ?? "");
      const title = String(config.title ?? bookId);
      if (bookId) {
        await ensureBookExpertTeamAsset({
          bookId,
          title,
          creatorUserId: currentIdentity().userId,
        }).catch(() => undefined);
      }
    },
    async loadBook(bookId) {
      const row = await readBook(bookId);
      // 列是投影，config 才是全量——回读时还原完整 BookConfig。
      return row ? (row.config as never) : null;
    },
    async listBooks() {
      // 作品库只列自己的。拿不到身份就返回空，不倒出所有人的书。
      return (await listBookRows(currentIdentity().userId)).map((row) => row.id);
    },
    async deleteBook(bookId) {
      await deleteBook(bookId);
    },
    async listChapters(bookId, number) {
      return (await listChapters(bookId, number)).map((row) => ({
        meta: row.meta as never,
        objectPath: row.objectPath,
        contentSha256: row.contentSha256,
      }));
    },
    async saveChapters(bookId, rows) {
      /*
       * 索引写入**不许擦掉对象路径**。
       *
       * 调用方（StateManager.saveChapterIndex）手里只有章节 meta，没有正文
       * 在对象存储里的键——它传的是空串。直接 replace 就会把正文落库时写下的
       * object_path / content_sha256 冲成空，于是「正文在哪」这条线断了，
       * 而且是**下一章写完时**才断，查起来完全对不上因果。
       * 所以空值视为「这次不带」，保留库里已有的。
       */
      await replaceChapters(bookId, rows.map((row) => {
        const meta = row.meta as unknown as {
          number: number; title?: string; status?: string; wordCount?: number;
        };
        return {
          number: meta.number,
          title: meta.title ?? "",
          status: meta.status ?? "draft",
          wordCount: meta.wordCount ?? 0,
          objectPath: row.objectPath,
          contentSha256: row.contentSha256,
          // 完整 meta 进 JSONB：章纲、审计问题、长度告警都跟着章走，
          // 只留几个投影列会把它们丢掉。
          meta: row.meta as unknown as Record<string, unknown>,
        };
      }));
    },
    async putFile(bookId, relPath, content) {
      await putBookFile(bookId, relPath, content, options);
    },
    async readFile(bookId, relPath) {
      return readBookFile(bookId, relPath);
    },
    async readFileSnapshot(bookId, relPath) {
      return readBookFileSnapshot(bookId, relPath);
    },
    async putFileBytes(bookId, relPath, content) {
      await putBookFileBytes(bookId, relPath, content, options);
    },
    async readFileBytes(bookId, relPath) {
      return readBookFileBytes(bookId, relPath);
    },
    async deleteFile(bookId, relPath) {
      await deleteBookFile(bookId, relPath, options);
    },
    async listFiles(bookId) {
      return listBookFiles(bookId);
    },
  };
}
