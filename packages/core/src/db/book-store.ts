/**
 * 书：元数据与章节索引在 PG，正文与设定文档在对象存储。
 *
 * 替代「整本书摊在 `books/<id>/`」那套。换掉它的理由和母本一样，只是更重要
 * ——书稿是**用户自己写出来的东西**，丢了没法重建：
 *
 *   - 磁盘是真相源，对象存储只是跑完一整本才做一次的快照；
 *   - 作品库列表要逐个读 book.json，没法按条件查；
 *   - 换台机器得搬目录。
 *
 * 对象布局：
 *   books/<bookId>/chapters/<file>.md      正文
 *   books/<bookId>/story/<相对路径>         世界观 / 大纲 / 角色卡 / 伏笔池…
 *
 * 与 manuscripts/ 前缀的区别：那是**按时间戳的整本快照**（回滚用），
 * 这里是**当前这一版**（读写用）。两者用途不同，不要合并。
 */
import { PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { getS3, bucketName, readSourceObjectBytes, listCachedSourceKeys } from "./source-store.js";
import { appendWorkbenchEvent } from "./workbench-events.js";
import { queryStrict, requirePool } from "./pool.js";
import { assertBookExecutionWritable } from "./book-execution-transfer.js";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import { BookMemorySourceStore, assertBookMemorySourcePath, bookMemoryPathFromSourceRef, isBookMemoryInternalPath } from "./book-memory-source-store.js";
import type { MemoryScope, MemorySource } from "@skoob/memory/contracts";
import type { PoolClient } from "pg";
import type { BookFileSnapshot } from "../state/book-persistence.js";
import { defaultChapterLength } from "../utils/length-metrics.js";
import type { ChapterCatalogMode } from "../creation-loop/cycle-plan-adapter.js";
import { assertBotBookAccess, currentBotBookIds, botCanAccessBook, bindCreatedBotBook, acceptCreatedBotBook } from "./bot-book-access.js";

/** bookId 会被拼进对象键——脏值等于写到别的前缀去。 */
function assertBookIdSyntax(value: string): void {
  if (!value || value.includes("/") || value.includes("\\") || value.split(/[\\/]/u).includes("..")) {
    throw new Error(`bookId is invalid: ${value}`);
  }
}
export function assertBookId(value: string): void { assertBookIdSyntax(value); assertBotBookAccess(value); }

export function bookPrefix(bookId: string): string {
  assertBookId(bookId);
  return `books/${bookId}/`;
}

export interface BookRow {
  readonly id: string;
  readonly title: string;
  readonly genre: string;
  readonly platform: string;
  readonly status: string;
  readonly language: string | null;
  readonly targetChapters: number;
  readonly chapterWordCount: number;
  readonly creationMode: "guided" | "conversation" | "film";
  /** 完整的 BookConfig —— 上面那些列是它的投影。 */
  readonly config: Record<string, unknown>;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** 主人。历史数据为 null（无主，需认领）。 */
  readonly ownerUserId: string | null;
  /** 封面在对象存储的键；空串表示没设，前端回落到渐变。 */
  readonly coverKey: string;
}

export interface ChapterRow {
  readonly number: number;
  readonly title: string;
  readonly status: string;
  readonly wordCount: number;
  readonly objectPath: string;
  readonly contentSha256: string;
  readonly meta: Record<string, unknown>;
}

interface RawBook {
  // 库里 id 是 bigint 代理主键（迁移 096），书的业务身份是 slug。
  // 这层翻译只在数据访问层做：上层 BookRow.id 仍是那个文本书名 id。
  slug: string; title: string; genre: string; platform: string; status: string;
  language: string | null; target_chapters: number; chapter_word_count: number;
  creation_mode: string; config: Record<string, unknown>;
  owner_user_id: string | null;
  cover_key?: string;
  created_at: Date; updated_at: Date;
}

function toBook(r: RawBook): BookRow {
  return {
    id: r.slug, title: r.title, genre: r.genre, platform: r.platform, status: r.status,
    language: r.language, targetChapters: r.target_chapters, chapterWordCount: r.chapter_word_count,
    creationMode: r.creation_mode === "conversation" || r.creation_mode === "film"
      ? r.creation_mode : "guided",
    config: r.config, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
    ownerUserId: r.owner_user_id ?? null,
    coverKey: r.cover_key ?? "",
  };
}

/**
 * 写入书配置。列是 config 的投影，一起更新——两者漂了就会出现
 * 「作品库显示的书名和打开后的不一样」。
 */
/**
 * 写入书配置。
 *
 * `ownerUserId` 只在**第一次**写进去（`COALESCE(book.owner_user_id, EXCLUDED...)`）：
 * 归属定了就不该被后续的任何一次保存改掉——那意味着别人存一次就把书拿走了。
 */
export async function saveBook(
  config: Record<string, unknown>,
  ownerUserId?: string | null,
): Promise<BookRow> {
  const id = String(config.id ?? "");
  assertBookIdSyntax(id);
  const allowedExisting = botCanAccessBook(id);
  const mode = config.creationMode;
  let created = false;
  const rows = await withBookWrite(id, async (db, existing) => {
    if (existing) assertBotBookAccess(id);
    const result = (await db.query<RawBook>(
    `INSERT INTO book (
       slug, title, genre, platform, status, language,
       target_chapters, chapter_word_count, creation_mode, config, owner_user_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (slug) DO UPDATE SET
       owner_user_id = COALESCE(book.owner_user_id, EXCLUDED.owner_user_id),
       title = EXCLUDED.title, genre = EXCLUDED.genre, platform = EXCLUDED.platform,
       status = EXCLUDED.status, language = EXCLUDED.language,
       target_chapters = EXCLUDED.target_chapters,
       chapter_word_count = EXCLUDED.chapter_word_count,
       creation_mode = EXCLUDED.creation_mode,
       config = EXCLUDED.config
         || CASE WHEN book.config ? 'chapterCatalogMode'
           THEN jsonb_build_object('chapterCatalogMode', book.config->'chapterCatalogMode') ELSE '{}'::jsonb END
         || CASE WHEN jsonb_typeof(book.config #> '{creationLoop,thinking}') = 'boolean'
           THEN jsonb_build_object('creationLoop', COALESCE(NULLIF(EXCLUDED.config->'creationLoop', 'null'::jsonb), '{}'::jsonb)
             || jsonb_build_object('thinking', book.config #> '{creationLoop,thinking}')) ELSE '{}'::jsonb END,
       updated_at = now()
     WHERE $12::boolean
     RETURNING *`,
    [
      id,
      String(config.title ?? id),
      String(config.genre ?? ""),
      String(config.platform ?? "other"),
      String(config.status ?? "outlining"),
      typeof config.language === "string" ? config.language : null,
      Number(config.targetChapters ?? 200),
      Number(config.chapterWordCount ?? defaultChapterLength(config.language === "en" ? "en" : "zh")),
      mode === "conversation" || mode === "film" ? mode : "guided",
      JSON.stringify(config),
      ownerUserId ?? null,
      allowedExisting,
    ],
    )).rows;
    if (!result.length) { assertBotBookAccess(id); throw new Error("BOOK_CREATE_CONFLICT"); }
    if (!existing) { await bindCreatedBotBook(db, id, result[0]!.owner_user_id); created = true; }
    return result;
  });
  if (created) acceptCreatedBotBook(id);
  return toBook(rows[0]!);
}

export async function readBook(bookId: string, db?: Pick<PoolClient, "query">): Promise<BookRow | null> {
  assertBookIdSyntax(bookId);
  // Creation probes may check a fresh ID; they must not expose an existing unbound book.
  if (!botCanAccessBook(bookId)) {
    const exists = db ? (await db.query("SELECT id FROM book WHERE slug=$1", [bookId])).rows
      : await queryStrict("SELECT id FROM book WHERE slug=$1", [bookId]);
    if (!exists.length) return null;
    assertBotBookAccess(bookId);
  }
  const sql="SELECT slug,title,genre,platform,status,language,target_chapters,chapter_word_count,creation_mode,config,owner_user_id,cover_key,created_at,updated_at FROM book WHERE slug = $1";
  const rows = db ? (await db.query<RawBook>(sql, [bookId])).rows : await queryStrict<RawBook>(sql, [bookId]);
  return rows[0] ? toBook(rows[0]) : null;
}

export async function readBookWorkbenchAssets(bookId: string) {
  assertBookId(bookId);
  const [row] = await queryStrict<{ styleAssetIds: string[] | null; sourceInheritance: unknown }>(
    `SELECT config->'styleAssetIds' AS "styleAssetIds", config->'sourceInheritance' AS "sourceInheritance"
     FROM book WHERE slug=$1`, [bookId],
  );
  return row ? { styleAssetIds: row.styleAssetIds ?? [], sourceInheritance: row.sourceInheritance } : null;
}

/** The book's current model thinking setting. */
export async function readBookCreationThinking(bookId: string): Promise<boolean | undefined> {
  assertBookId(bookId);
  const [row] = await queryStrict<{ thinking: unknown }>(
    "SELECT config #> '{creationLoop,thinking}' AS thinking FROM book WHERE slug = $1", [bookId],
  );
  return typeof row?.thinking === "boolean" ? row.thinking : undefined;
}

export async function writeBookCreationThinking(bookId: string, thinking: boolean): Promise<boolean> {
  assertBookId(bookId);
  const rows = await queryStrict<{ ok: boolean }>(
    `UPDATE book SET config = jsonb_set(config, '{creationLoop}',
       COALESCE(NULLIF(config->'creationLoop', 'null'::jsonb), '{}'::jsonb) || jsonb_build_object('thinking', $2::boolean)),
       updated_at = now() WHERE slug = $1 RETURNING true AS ok`,
    [bookId, thinking],
  );
  return rows.length > 0;
}

export async function readBookChapterCatalogMode(bookId: string): Promise<ChapterCatalogMode> {
  assertBookId(bookId);
  const [row] = await queryStrict<{ mode: string | null }>(
    "SELECT config ->> 'chapterCatalogMode' AS mode FROM book WHERE slug = $1", [bookId],
  );
  return row?.mode === "full" ? "full" : "cycle";
}

/** 保存作者的选择，避免后台以先前读到的整份配置回写时覆盖此字段。 */
export async function writeBookChapterCatalogMode(bookId: string, mode: ChapterCatalogMode): Promise<boolean> {
  assertBookId(bookId);
  const rows = await queryStrict<{ ok: boolean }>(
    "UPDATE book SET config = jsonb_set(config, '{chapterCatalogMode}', to_jsonb($2::text)), updated_at = now() WHERE slug = $1 RETURNING true AS ok",
    [bookId, mode],
  );
  return rows.length > 0;
}

/** 改显示书名，业务身份和其他配置保持不变；不要求有创作任务流。 */
export async function renameBook(bookId: string, title: string, userId: string | null): Promise<BookRow> {
  assertBookId(bookId);
  if (typeof title !== "string" || !title.trim() || title.includes("\0")) throw new Error("书名不能为空或包含空字符。");
  const rows = await queryStrict<RawBook>(
    `UPDATE book SET title=$2,
       config=config || jsonb_build_object('title',$2::text,'updatedAt',$4::text), updated_at=now()
     WHERE slug=$1 AND owner_user_id=$3 RETURNING *`,
    [bookId, title.trim(), userId, new Date().toISOString()],
  );
  if (!rows[0]) throw new Error("无权修改该书书名或作品不存在。");
  return toBook(rows[0]);
}

/**
 * 作品库：**只列这个人自己的书**。
 *
 * 从前是 `SELECT *, slug AS id FROM book`，A 写的书 B 登录后全看得到。无主的书
 * （owner_user_id IS NULL，历史数据）对谁都不显示——比默认归给某个人安全，
 * 用 `npm run books:claim -- <userId>` 认领。
 *
 * 不传 userId 返回空：宁可作品库空着让人去登录，也不要在拿不到身份时
 * 把所有人的书倒出来。
 */
export async function listBookRows(userId?: string | null): Promise<ReadonlyArray<BookRow>> {
  if (!userId) return [];
  // 自己发起的 + 参与共创 / 围观的（两条单表查询，全库禁 JOIN）。
  const memberOf = await memberBookIds(userId);
  const rows = await queryStrict<RawBook>(
    `SELECT *, slug AS id FROM book WHERE (owner_user_id = $1 OR slug = ANY($2::text[]))
      AND ($3::text[] IS NULL OR slug=ANY($3::text[])) ORDER BY updated_at DESC, slug`,
    [userId, memberOf, currentBotBookIds() ?? null],
  );
  return rows.map(toBook);
}

/* ── 作品库列表页的一次读齐 ─────────────────────────────────── */

/** 作品库列表行：列投影 + config 里仅有的两个运行期键，不搬全量 config。 */
export interface BookListPageRow {
  readonly id: string;
  readonly title: string;
  readonly genre: string;
  readonly platform: string;
  readonly status: string;
  readonly language: string | null;
  readonly targetChapters: number;
  readonly chapterWordCount: number;
  readonly creationMode: "guided" | "conversation" | "film";
  readonly coverKey: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly creationLoop: Record<string, unknown> | null;
  readonly tianyanGraphId: string | null;
  readonly chaptersWritten: number;
  /** 我在这本书里的角色：发起人 / 共创者 / 围观者。 */
  readonly role: BookRole;
}

interface RawBookListRow {
  slug: string; title: string; genre: string; platform: string; status: string;
  language: string | null; target_chapters: number; chapter_word_count: number;
  creation_mode: string; cover_key?: string; created_at: Date; updated_at: Date;
  creation_loop: Record<string, unknown> | null; tianyan_graph_id: string | null;
  owner_user_id: string | null;
}

/**
 * 作品库列表分别读取成员关系、书目字段与进度聚合，不读取文件。
 *
 * 原来列表对每本书做三件重活：读全量 config、推「下一章号」（扫章节索引并
 * 重建结构化状态，走对象存储，服务重启后第一刷尤其慢）、再单查一次封面键——
 * 十几本书就是几十次存储往返。而「写到第几章」这个数字，章节索引本来就在
 * book_chapter 里（saveChapterIndex 每次都双写 PG），这里直接按同一条
 * 「连续前缀」规则在数据库里聚合。config 只取循环标识、状态、策略与图谱标识。
 */
export async function listBookListPage(userId?: string | null): Promise<ReadonlyArray<BookListPageRow>> {
  if (!userId) return [];
  const memberRoles = new Map((await queryStrict<{ book_id: string; role: BookRole }>(
    `SELECT book_id, role FROM book_member WHERE user_id = $1`, [userId],
  )).map((m) => [m.book_id, m.role]));
  const rows = await queryStrict<RawBookListRow>(
    `SELECT slug, title, genre, platform, status, language, target_chapters, chapter_word_count,
            creation_mode, cover_key, created_at, updated_at,
            CASE WHEN config->'creationLoop' IS NULL THEN NULL ELSE jsonb_build_object(
              'loopId',config#>>'{creationLoop,loopId}','status',config#>>'{creationLoop,status}',
              'strategy',config#>>'{creationLoop,strategy}') END AS creation_loop,
            config->>'tianyanGraphId' AS tianyan_graph_id,
            owner_user_id
       FROM book WHERE (owner_user_id = $1 OR slug = ANY($2::text[]))
         AND ($3::text[] IS NULL OR slug=ANY($3::text[])) ORDER BY updated_at DESC, slug`,
    [userId, [...memberRoles.keys()], currentBotBookIds() ?? null],
  );
  const slugs = rows.map((r) => r.slug);
  const progress = slugs.length > 0
    ? await queryStrict<{ book_id: string; chapters_written: number }>(
      `WITH numbered AS (
         SELECT book_id,number,row_number() OVER (PARTITION BY book_id ORDER BY number) AS position
         FROM book_chapter WHERE book_id=ANY($1::text[]) AND number>0 AND status<>'planned'
       ) SELECT book_id,COALESCE(min(position-1) FILTER (WHERE number<>position),count(*))::int AS chapters_written
         FROM numbered GROUP BY book_id`, [slugs])
    : [];
  const progressByBook = new Map(progress.map(row => [row.book_id, row.chapters_written]));
  return rows.map((r) => ({
    id: r.slug,
    title: r.title,
    genre: r.genre,
    platform: r.platform,
    status: r.status,
    language: r.language,
    targetChapters: r.target_chapters,
    chapterWordCount: r.chapter_word_count,
    creationMode: r.creation_mode === "conversation" || r.creation_mode === "film"
      ? r.creation_mode as "conversation" | "film"
      : "guided",
    coverKey: r.cover_key ?? "",
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    creationLoop: r.creation_loop,
    tianyanGraphId: r.tianyan_graph_id,
    chaptersWritten: progressByBook.get(r.slug) ?? 0,
    role: r.owner_user_id === userId ? "owner" : memberRoles.get(r.slug) ?? "viewer",
  }));
}

/* ── 共创成员（128）：发起人 = book.owner_user_id；共创者 / 围观者在 book_member ── */

/** 一本书里的角色。owner = 发起人；co_creator = 共创者（共同拥有、可写）；viewer = 只读。 */
export type BookRole = "owner" | "co_creator" | "viewer";

async function memberBookIds(userId: string): Promise<string[]> {
  const rows = await queryStrict<{ book_id: string }>(`SELECT book_id FROM book_member WHERE user_id = $1`, [userId]);
  return rows.map((r) => r.book_id);
}

/**
 * 这个人在这本书里是什么角色（没有关系返回 null）。
 *
 * 所有「能不能读 / 能不能写这本书」的判断都应该走这里（或下面两个包装），
 * 而不是自己比 owner_user_id——共创之后，「书主」不再是唯一能写的人。
 */
export async function bookRole(bookId: string, userId: string | null): Promise<BookRole | null> {
  if (!userId) return null;
  assertBookId(bookId);
  const owner = await bookOwnerId(bookId);
  if (owner === undefined || owner === null) return null;
  if (owner === userId) return "owner";
  const rows = await queryStrict<{ role: BookRole }>(
    `SELECT role FROM book_member WHERE book_id = $1 AND user_id = $2`, [bookId, userId],
  );
  return rows[0]?.role ?? null;
}

/** 能写这本书：发起人或共创者（共同拥有）。 */
export async function canWriteBook(bookId: string, userId: string | null): Promise<boolean> {
  const role = await bookRole(bookId, userId);
  return role === "owner" || role === "co_creator";
}

/**
 * 这本书是不是这个人的。
 *
 * 单本读取也要过这道：bookId 是书名派生的，猜得到——只在列表上过滤，
 * 等于门没锁只是没挂牌子。无主的书（历史数据）谁都不放行。
 */
export async function isBookOwner(bookId: string, userId: string | null): Promise<boolean> {
  if (!userId) return false;
  assertBookId(bookId);
  const rows = await queryStrict<{ owner_user_id: string | null }>(
    `SELECT owner_user_id FROM book WHERE slug = $1`, [bookId],
  );
  return rows[0]?.owner_user_id === userId;
}

/**
 * 这个人能不能**围观**这本书。
 *
 * ── 为什么不是「谁都能看」也不是「只有主人能看」 ──
 *
 * 书是按人隔离的，所以默认谁也进不来。但剧场的意义在于有人一起看：
 * 判据用**已经存在的那个事实**——你的化身在不在这本书里（user_assistant_book）。
 * 化身进了这本书，就说明主人把你拉进了这个故事；把化身关掉（archived）
 * 就是「我暂时不在场」，围观资格跟着没。
 *
 * 这样不用新造一张协作表，也不会出现「表里写着有权限、故事里根本没这个人」
 * 的两套事实。
 */
export async function canSpectateBook(bookId: string, userId: string | null): Promise<boolean> {
  if (!userId) return false;
  assertBookId(bookId);
  if (await isBookOwner(bookId, userId)) return true;
  // 共创成员（含围观者）都能看。
  const member = await queryStrict<{ ok: boolean }>(
    `SELECT true AS ok FROM book_member WHERE book_id = $1 AND user_id = $2 LIMIT 1`, [bookId, userId],
  );
  if (member.length > 0) return true;
  // 化身自 071 起住在 user_assistant / user_assistant_book（旧的 agent / agent_book 行已删）。
  // 单表查询（全库禁 JOIN）：先拿本人化身，再看它有没有绑定这本书。
  const mineRows = await queryStrict<{ id: string }>(
    `SELECT id FROM user_assistant WHERE owner_user_id = $1 AND status <> 'archived'`,
    [userId],
  );
  if (mineRows.length === 0) return false;
  const mine = await queryStrict<{ ok: boolean }>(
    `SELECT true AS ok FROM user_assistant_book WHERE assistant_id = $1 AND book_id = $2 LIMIT 1`,
    [mineRows[0]!.id, bookId],
  );
  return mine.length > 0;
}

/**
 * 这本书的主人是谁。
 *
 * 三种情况必须分开，`isBookOwner` 把它们都压成了 false：
 *   · `undefined` —— 库里**没有**这本书（老书还没入库，磁盘上有）
 *   · `null`      —— 有这本书，但**无主**（历史数据）
 *   · 字符串      —— 明确属于某个人
 *
 * 门禁只该拦第三种且不是你的那一类。分不清的话，存量用户会被挡在自己的书外面
 * ——那比漏一个权限更糟：功能直接不能用，而且看不出为什么。
 */
export async function bookOwnerId(bookId: string): Promise<string | null | undefined> {
  assertBookId(bookId);
  const rows = await queryStrict<{ owner_user_id: string | null }>(
    `SELECT owner_user_id FROM book WHERE slug = $1`, [bookId],
  );
  return rows.length === 0 ? undefined : rows[0]!.owner_user_id;
}

export async function deleteBook(bookId: string, beforeDelete?: (db: PoolClient) => Promise<void>): Promise<void> {
  assertBookId(bookId);
  // 全库禁用外键（049）：子表按 ID 显式删，不再依赖级联；对象存储里的正文单独清。
  const pool = requirePool();
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const found = await db.query<{ owner_user_id: string | null }>(
      "SELECT owner_user_id FROM book WHERE slug=$1 FOR UPDATE", [bookId],
    );
    // Include co-creators' book scopes; account-level memory and other books survive.
    const ownerId = found.rows[0]?.owner_user_id;
    await db.query("DELETE FROM agent_memory_session_logicals WHERE book_id=$1", [bookId]);
    const memory = new AgentMemoryStore(pool);
    const owners = await memory.listScopeOwners("book", bookId, db);
    for (const owner of new Set([...owners, ...(ownerId ? [ownerId] : [])])) {
      const scopes = await memory.listScopes(owner, { domain: "book", domainId: bookId }, db);
      for (const scope of scopes) await memory.purgeScopeInTransaction(db, scope);
    }
    await beforeDelete?.(db);
    await db.query("DELETE FROM book_chapter WHERE book_id=$1", [bookId]);
    await db.query("DELETE FROM book_content_projections WHERE book_id=$1", [bookId]);
    await db.query("DELETE FROM book_write_lock WHERE book_id=$1", [bookId]);
    // 共创成员、邀请、化身绑定跟着书走（化身本身属于账号，不删）。
    await db.query("DELETE FROM book_member WHERE book_id=$1", [bookId]);
    await db.query("DELETE FROM book_invite WHERE book_id=$1", [bookId]);
    await db.query("DELETE FROM user_assistant_book WHERE book_id=$1", [bookId]);
    await db.query("DELETE FROM book WHERE slug=$1", [bookId]);
    // Keep the book row available for retry if storage cleanup fails.
    await deleteBookObjects(bookId);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
  finally { db.release(); }
}

/* ── 章节索引 ─────────────────────────────────────────────────── */

interface RawChapter {
  number: number; title: string; status: string; word_count: number;
  object_path: string; content_sha256: string; meta: Record<string, unknown>;
}

const toChapter = (r: RawChapter): ChapterRow => ({
  number: r.number, title: r.title, status: r.status, wordCount: r.word_count,
  objectPath: r.object_path, contentSha256: r.content_sha256, meta: r.meta,
});

export async function listChapterCatalog(bookId: string) {
  assertBookId(bookId);
  const rows = await queryStrict<{ meta: Record<string, unknown> }>(
    "SELECT meta FROM book_chapter WHERE book_id=$1 ORDER BY number", [bookId],
  );
  return rows.map(row => row.meta);
}

export async function listChapters(bookId: string, number?: number): Promise<ReadonlyArray<ChapterRow>> {
  assertBookId(bookId);
  const rows = await queryStrict<RawChapter>(
    `SELECT number, title, status, word_count, object_path, content_sha256, meta
     FROM book_chapter WHERE book_id = $1 ${number === undefined ? "ORDER BY number" : "AND number = $2"}`,
    number === undefined ? [bookId] : [bookId, number],
  );
  return rows.map(toChapter);
}

export async function upsertChapter(bookId: string, row: ChapterRow): Promise<void> {
  assertBookId(bookId);
  await withBookWrite(bookId, async (db) => {
    await db.query(
      `INSERT INTO book_chapter (
         book_id, number, title, status, word_count, object_path, content_sha256, meta
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (book_id, number) DO UPDATE SET
         title = EXCLUDED.title, status = EXCLUDED.status,
         word_count = EXCLUDED.word_count,
         object_path = COALESCE(NULLIF(EXCLUDED.object_path, ''), book_chapter.object_path),
         content_sha256 = COALESCE(NULLIF(EXCLUDED.content_sha256, ''), book_chapter.content_sha256),
         meta = EXCLUDED.meta,
         updated_at = now()`,
      [bookId, row.number, row.title, row.status, row.wordCount,
       row.objectPath, row.contentSha256, JSON.stringify(row.meta)],
    );
    await appendWorkbenchEvent(db, bookId, "creation-loop:catalog", { bookId, reloadCatalog: true });
  });
}

/** 整份索引替换（写作循环重排章节时用）。 */
export async function replaceChapters(
  bookId: string, rows: ReadonlyArray<ChapterRow>,
): Promise<void> {
  assertBookId(bookId);
  await withBookWrite(bookId, async (db, book) => {
    const existing = await db.query<{
      number: number; object_path: string; content_sha256: string; source_ref: string | null;
    }>("SELECT number,object_path,content_sha256,source_ref FROM book_chapter WHERE book_id=$1", [bookId]);
    const chaptersByNumber = new Map(existing.rows.map(row => [row.number, row]));
    const scope = sourceScope(bookId, book);
    const sources = scope ? await new AgentMemoryStore(requirePool()).listSources(scope, db) : [];
    const sourcesByRef = new Map(sources.map(source => [source.sourceRef, source]));
    await db.query("DELETE FROM book_chapter WHERE book_id=$1", [bookId]);
    if (rows.length > 0) {
      const numbers: number[] = [];
      const titles: string[] = [];
      const statuses: string[] = [];
      const wordCounts: number[] = [];
      const objectPaths: string[] = [];
      const hashes: string[] = [];
      const metas: string[] = [];
      const sourceRefs: Array<string | null> = [];
      const sourceRevisions: Array<string | null> = [];
      for (const row of rows) {
        const prior = chaptersByNumber.get(row.number);
        const fileName = typeof row.meta.fileName === "string" ? row.meta.fileName : null;
        const sourceRef = prior?.source_ref ?? (fileName ? `book-file:chapters/${fileName}` : `book-file:${row.objectPath}`);
        const source = sourcesByRef.get(sourceRef);
        // Catalog readers use logical paths; only the source manifest contains internal object keys.
        const objectPath = source
          ? (source.deleted ? "" : bookMemoryPathFromSourceRef(source.sourceRef) ?? "")
          : row.objectPath || prior?.object_path || "";
        numbers.push(row.number);
        titles.push(row.title);
        statuses.push(row.status);
        wordCounts.push(row.wordCount);
        objectPaths.push(objectPath);
        hashes.push(source ? source.contentHash ?? "" : row.contentSha256 || prior?.content_sha256 || "");
        metas.push(JSON.stringify(row.meta));
        sourceRefs.push(source?.sourceRef ?? null);
        sourceRevisions.push(source?.revisionId ?? null);
      }
      await db.query(
        `INSERT INTO book_chapter(book_id,number,title,status,word_count,object_path,content_sha256,meta,source_ref,source_revision)
         SELECT $1, u.number, u.title, u.status, u.word_count, u.object_path, u.content_sha256, u.meta::jsonb, u.source_ref, u.source_revision
         FROM unnest($2::int[], $3::text[], $4::text[], $5::int[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[])
           AS u(number, title, status, word_count, object_path, content_sha256, meta, source_ref, source_revision)`,
        [bookId, numbers, titles, statuses, wordCounts, objectPaths, hashes, metas, sourceRefs, sourceRevisions],
      );
    }
    await appendWorkbenchEvent(db, bookId, "creation-loop:catalog", { bookId, reloadCatalog: true });
  });
}

/** 下一章章号。空书是 1。 */
export async function nextChapterNumber(bookId: string): Promise<number> {
  assertBookId(bookId);
  const rows = await queryStrict<{ n: number | null }>(
    `SELECT max(number) AS n FROM book_chapter WHERE book_id = $1`, [bookId],
  );
  return (rows[0]?.n ?? 0) + 1;
}

/* ── 正文与设定文档：对象存储 ───────────────────────────────────── */

type BookSourceState = { owner_user_id: string | null; memory_source_version: number };

function sourceScope(bookId: string, book?: BookSourceState): MemoryScope | null {
  return book?.owner_user_id && book.memory_source_version === 1
    ? { ownerId: book.owner_user_id, domain: "book", domainId: bookId, branchKey: "main" } : null;
}

async function sourceState(bookId: string): Promise<BookSourceState | undefined> {
  return (await queryStrict<BookSourceState>(
    "SELECT owner_user_id,memory_source_version FROM book WHERE slug=$1", [bookId],
  ))[0];
}
async function withBookWrite<T>(
  bookId: string, action: (db: PoolClient, book: BookSourceState | undefined) => Promise<T>,
): Promise<T> {
  const db = await requirePool().connect();
  try {
    await db.query("BEGIN");
    await assertBookExecutionWritable(bookId, false, db);
    // 同书互斥由应用层书锁（acquireBookLock/创作循环串行）保证；DB 层不再加
    // FOR UPDATE 行锁——事务内含对象存储上传时，行锁持有时间被公网往返放大，
    // 会把整个连接池排队堵死（2026-10-06 实测单用户打出 10s 延迟的根因）。
    const found = await db.query<BookSourceState & { id: string }>(
      "SELECT id,owner_user_id,memory_source_version FROM book WHERE slug=$1", [bookId],
    );
    if ((await db.query("SELECT id FROM book_deletion WHERE slug=$1", [bookId])).rowCount) {
      throw new Error("作品已删除或正在删除，请重试删除；如需重新创作，请新建作品。");
    }
    const result = await action(db, found.rows[0]);
    // Source writes choose the executor for their derived graph/RAG work.
    await db.query("UPDATE book SET execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') WHERE slug=$1 AND execution_host IS DISTINCT FROM coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared')", [bookId]);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}

/** Runtime state and materialized catalogs are not long-term story evidence. */
function isPersistentBookSource(path: string): boolean {
  if (path === "chapters/index.json") return false;
  const parts = path.split("/");
  // Match the derived-story directories excluded by StateManager.syncBookObjects.
  if (parts[0] === "story" && parts.slice(1, -1).some(dir => ["runtime", "snapshots", "state", "tianyan"].includes(dir))) return false;
  return /^(?:chapters|story)\/.+\.(?:md|txt|json)$/u.test(path);
}

async function admitMemorySources(
  db: PoolClient, bookId: string, book: BookSourceState | undefined, path: string, requested?: boolean,
): Promise<void> {
  if (book?.owner_user_id && requested && isPersistentBookSource(path) && book.memory_source_version === 0) {
    await db.query("UPDATE book SET memory_source_version=1 WHERE slug=$1", [bookId]);
    book.memory_source_version = 1;
  }
}

/** Read content and graph reference from the same committed source revision.
 *  非持久路径（runtime/state/快照类派生数据）不走记忆源链：它们的真相是覆盖写
 *  本体，指针链只会留下过期影子，还曾在写侧配出无引用的哈希副本
 *  （2026-10-07 run-log 写放大事故）。 */
export async function readBookFileSnapshot(bookId: string, relPath: string): Promise<BookFileSnapshot> {
  assertBookId(bookId);
  assertBookMemorySourcePath(relPath);
  const scope = isPersistentBookSource(relPath) ? sourceScope(bookId, await sourceState(bookId)) : null;
  if (scope) {
    const found = await new BookMemorySourceStore(new AgentMemoryStore(requirePool())).read(
      scope, relPath, ref => getBytes(`${bookPrefix(bookId)}${ref}`),
    );
    if (found) return {
      content: found.content === null ? null : new TextDecoder("utf-8", { fatal: true }).decode(found.content),
      objectPath: found.source.contentRef ? `${bookPrefix(bookId)}${found.source.contentRef}` : "",
      contentSha256: found.source.contentHash, revisionId: found.source.revisionId,
    };
  }
  const objectPath = `${bookPrefix(bookId)}${relPath}`;
  return { content: await get(objectPath), objectPath, contentSha256: null, revisionId: null };
}

async function updateChapterSource(db: PoolClient, bookId: string, relPath: string, source: MemorySource): Promise<void> {
  const number = /^chapters\/(\d{4})[^/]*\.md$/u.exec(relPath)?.[1];
  if (!number) return;
  await db.query(`UPDATE book_chapter SET object_path=$3,content_sha256=$4,source_ref=$5,source_revision=$6,updated_at=now()
    WHERE book_id=$1 AND number=$2 AND ($7=false OR source_ref=$5)`,
    [bookId, Number(number), source.deleted ? "" : relPath, source.contentHash ?? "", source.sourceRef, source.revisionId, source.deleted]);
}

async function put(key: string, body: string | Uint8Array, contentType: string): Promise<void> {
  const s3 = getS3();
  if (!s3) throw new Error("对象存储未配置（SKOOB_S3_*）：书稿没有别的落脚处。");
  await s3.send(new PutObjectCommand({ Bucket: bucketName(), Key: key, Body: body, ContentType: contentType }));
}

async function get(key: string): Promise<string | null> {
  const s3 = getS3();
  if (!s3) return null;
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucketName(), Key: key }));
    return (await res.Body?.transformToString("utf-8")) ?? null;
  } catch {
    return null;
  }
}

/** 写一个书内文件（`chapters/0001_x.md`、`story/outline/story_frame.md`…）。 */
export async function putBookFile(bookId: string, relPath: string, content: string, options: { memorySources?: boolean } = {}): Promise<void> {
  await writeBookFile(bookId, relPath, new TextEncoder().encode(content),
    relPath.endsWith(".json") ? "application/json" : "text/markdown; charset=utf-8", options);
}

export async function readBookFile(bookId: string, relPath: string): Promise<string | null> {
  return (await readBookFileSnapshot(bookId, relPath)).content;
}

/** 二进制书内文件（EPUB 导出、生成的图片）：字节原样进对象存储。 */
export async function putBookFileBytes(bookId: string, relPath: string, content: Uint8Array, options: { memorySources?: boolean } = {}): Promise<void> {
  await writeBookFile(bookId, relPath, content, "application/octet-stream", options);
}

async function writeBookFile(
  bookId: string, relPath: string, bytes: Uint8Array, contentType: string, options: { memorySources?: boolean },
): Promise<void> {
  assertBookId(bookId);
  assertBookMemorySourcePath(relPath);
  const memory = new AgentMemoryStore(requirePool());
  // 事务粒度（2026-10-06 拥堵治理）：对象上传是公网 IO，**在事务外先完成**
  // （prepareSourcePut，失败=无痕）；withBookWrite 事务里只剩纯 SQL 指针/索引写，
  // 毫秒级提交。事务里做网络 IO 会把行锁与连接占用放大到公网往返量级，
  // 把整个连接池排队堵死——单用户 10s 延迟的根因，不再犯。
  // 这次写入会把书纳入记忆源（admitMemorySources 在事务里把版本 0→1）时，按纳管后的范围预先上传，
  // 否则事务里刚纳管却没有预传内容，记忆源记录就丢了。
  // **哈希副本只给持久书稿**（2026-10-07 写放大事故）：run-log/状态类派生文件
  // 每次写入都变哈希，副本只增不减且无指针引用——非持久路径一律覆盖写本体。
  const persistent = isPersistentBookSource(relPath);
  if (!persistent) {
    // Ephemeral runtime/preview objects are not memory sources; avoid opening a
    // 6-query PG transaction on every streaming preview delta.
    if (relPath.startsWith(".runtime/")) {
      await put(`${bookPrefix(bookId)}${relPath}`, bytes, contentType);
      return;
    }
    await put(`${bookPrefix(bookId)}${relPath}`, bytes, contentType);
    await withBookWrite(bookId, async () => {});
    return;
  }
  const state = await sourceState(bookId);
  const willAdmit = Boolean(state?.owner_user_id && options.memorySources && state.memory_source_version === 0);
  const preparedScope = sourceScope(bookId, willAdmit ? { ...state!, memory_source_version: 1 } : state);
  const prepared = preparedScope
    ? await new BookMemorySourceStore(memory).prepareSourcePut(
        preparedScope, relPath, bytes, (ref, data) => put(`${bookPrefix(bookId)}${ref}`, data, contentType))
    : null;
  // 写前还没纳入记忆源的书（memory_source_version=0，新书默认如此）：普通文件同样在事务外落对象存储。
  // 1426a5ae7 挪事务外时漏了这一支——prepared 为空就两个分支都不进，这类书的写入被静默丢弃。
  if (!prepared) await put(`${bookPrefix(bookId)}${relPath}`, bytes, contentType);
  await withBookWrite(bookId, async (db, book) => {
    await admitMemorySources(db, bookId, book, relPath, options.memorySources);
    const scope = sourceScope(bookId, book);
    if (scope && prepared) {
      const source = await new BookMemorySourceStore(memory).putPreparedInTransaction(db, prepared, { deferIndex: true });
      await updateChapterSource(db, bookId, relPath, source);
    }
  });
}

export async function readBookFileBytes(bookId: string, relPath: string): Promise<Uint8Array | null> {
  assertBookId(bookId);
  assertBookMemorySourcePath(relPath);
  const scope = isPersistentBookSource(relPath) ? sourceScope(bookId, await sourceState(bookId)) : null;
  if (scope) {
    const found = await new BookMemorySourceStore(new AgentMemoryStore(requirePool())).read(
      scope, relPath, ref => getBytes(`${bookPrefix(bookId)}${ref}`),
    );
    if (found) return found.content;
  }
  return getBytes(`${bookPrefix(bookId)}${relPath}`);
}

async function getBytes(key: string): Promise<Uint8Array | null> {
  if (!getS3()) return null;
  return readSourceObjectBytes(key);
}

/** 删一个书内文件。对象不在也算成功——调用方普遍是「删掉如果有」。
 *  非持久路径：删本体，顺手把可能存在的旧指针打成墓碑（listFiles 不再
 *  幻影列出）；持久路径：证据链墓碑，不删内容对象（修订历史可回看）。 */
export async function deleteBookFile(bookId: string, relPath: string, options: { memorySources?: boolean } = {}): Promise<void> {
  assertBookId(bookId);
  assertBookMemorySourcePath(relPath);
  await withBookWrite(bookId, async (db, book) => {
    await admitMemorySources(db, bookId, book, relPath, options.memorySources);
    const scope = sourceScope(bookId, book);
    const memory = new AgentMemoryStore(requirePool());
    // A deleted lazy object must not be fetched again from the cloud baseline.
    await db.query(`UPDATE book SET execution_transfer=jsonb_set(execution_transfer,'{deletedObjects}',
      coalesce(execution_transfer->'deletedObjects','[]'::jsonb) || to_jsonb($2::text))
      WHERE slug=$1 AND execution_transfer->>'direction'='incoming'`, [bookId, `${bookPrefix(bookId)}${relPath}`]);
    if (!isPersistentBookSource(relPath)) {
      const { deleteObjects } = await import("./source-store.js");
      await deleteObjects([`${bookPrefix(bookId)}${relPath}`]);
      if (scope && await memory.readSource(scope, `book-file:${relPath}`, db)) {
        await new BookMemorySourceStore(memory).deleteInTransaction(db, scope, relPath, { deferIndex: true });
      }
    } else if (scope) {
      const source = await new BookMemorySourceStore(memory).deleteInTransaction(db, scope, relPath, { deferIndex: true });
      await updateChapterSource(db, bookId, relPath, source);
    } else {
      const { deleteObjects } = await import("./source-store.js");
      await deleteObjects([`${bookPrefix(bookId)}${relPath}`]);
    }
  });
}

export function contentDigest(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}

/** 列出这本书在对象存储里的全部文件（相对 books/<id>/）。重建本地副本用。 */
export async function listBookFiles(bookId: string): Promise<ReadonlyArray<string>> {
  const paths = await listBookObjects(bookId);
  const scope = sourceScope(bookId, await sourceState(bookId));
  const sources = scope ? await new AgentMemoryStore(requirePool()).listSources(scope) : [];
  const visible = new Set(paths.filter(p => !isBookMemoryInternalPath(p)));
  for (const source of sources) {
    const path = bookMemoryPathFromSourceRef(source.sourceRef);
    if (!path) continue;
    if (source.deleted) visible.delete(path);
    else visible.add(path);
  }
  return [...visible];
}

async function listBookObjects(bookId: string): Promise<ReadonlyArray<string>> {
  const s3 = getS3();
  if (!s3) return [];
  const prefix = bookPrefix(bookId);
  const paths: string[] = (await listCachedSourceKeys(prefix)).map(key=>key.slice(prefix.length));
  let token: string | undefined;
  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: bucketName(), Prefix: prefix, ...(token ? { ContinuationToken: token } : {}),
    }));
    for (const o of res.Contents ?? []) {
      if (o.Key) paths.push(o.Key.slice(prefix.length));
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return paths;
}

async function deleteBookObjects(bookId: string): Promise<void> {
  const s3 = getS3();
  if (!s3) return;
  const prefix = bookPrefix(bookId);
  const paths = await listBookObjects(bookId);
  for (let i = 0; i < paths.length; i += 1000) {
    const result = await s3.send(new DeleteObjectsCommand({
      Bucket: bucketName(),
      Delete: { Objects: paths.slice(i, i + 1000).map((p) => ({ Key: `${prefix}${p}` })) },
    }));
    if (result.Errors?.length) throw new Error("部分作品文件删除失败，请重试删除。");
  }
}
