/**
 * 管理平台（若依）· 用户 / 作品 / 拆书管理接口。
 *
 * 消费方是后台管理前端（yudao-ui-admin-vue3 的 skoob/* 页面）：页面拿着若依
 * 令牌直调这些端点，platformAdminOnly 负责放行——内置管理员邮箱名单，或
 * 平台侧验过 skoob:admin / *:*:* 的若依令牌。普通 C 端用户打不进来。
 *
 * 管理边界（老板裁决 2026-09-19）：
 *   用户   只查 + 改（昵称/简介/启用禁用），**不删**——账号真源在中转站，
 *          本地删了下次登录原样同步回来，删除没有意义。
 *   作品   软删（status='dropped'，可恢复）与彻底删除并存；彻底删除连带
 *          章节/会话绑定/图谱/拆书登记/资产等全部子数据，不可恢复。
 *   拆书   与 C 端共用逻辑删除、恢复及永久删除规则，保留独立知识资产。
 *
 * 全库禁 JOIN（2026-09-09 裁决）：跨表按 ID 各查各的，内存拼装。
 */
import { Hono } from "hono";
import type { Context } from "hono";
import { join } from "node:path";
import {
  queryStrict,
  readBook, saveBook,
  readSourceRow, deleteSourceRow,
  isValidSourceId,
  listObjectKeys, deleteObjects,
} from "@skoob/core/db";
import { listBookSessions, appendTranscriptEvent, nextTranscriptSeq } from "@skoob/core";
import { identityOf, platformAdminOnly } from "./auth-context.js";
import { DeconstructionRecordError, manageDeconstructionRecord, hasManagedDeconstruction } from "./deconstruction-records.js";
import { isSafeBookId } from "./safety.js";

interface OwnerDirectory {
  readonly owners: Record<string, { email: string; username: string }>;
}

/** 按用户 id 批量查属主资料（app_user），禁 JOIN 规则下内存拼装。 */
async function ownerDirectory(userIds: ReadonlyArray<string | null>): Promise<OwnerDirectory> {
  const ids = [...new Set(userIds.filter((v): v is string => Boolean(v)))];
  if (ids.length === 0) return { owners: {} };
  const rows = await queryStrict<{ id: string; email: string; username: string }>(
    `SELECT slug AS id, email, username FROM app_user WHERE slug = ANY($1::text[])`, [ids],
  );
  const owners: Record<string, { email: string; username: string }> = {};
  for (const row of rows) owners[row.id] = { email: row.email, username: row.username };
  return { owners };
}

interface Page {
  readonly q: string; readonly limit: number; readonly offset: number;
}

function pageOf(c: Context, defaultLimit = 50): Page {
  const q = (c.req.query("q") ?? "").trim();
  const requestedLimit = Number(c.req.query("limit") ?? defaultLimit);
  const requestedOffset = Number(c.req.query("offset") ?? 0);
  const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 200) : defaultLimit;
  const offset = Number.isFinite(requestedOffset) ? Math.max(Math.trunc(requestedOffset), 0) : 0;
  return { q, limit, offset };
}

/* ══════════════ 用户（查 + 改，不删） ══════════════ */

interface RawUser {
  id: string; email: string; username: string; role: string;
  is_member: boolean; member_plan: string | null; member_expires_at: Date | null;
  display_name: string; bio: string; status: string; auth_source: string;
  first_seen_at: Date; last_seen_at: Date;
}

function toUserView(r: RawUser) {
  return {
    id: r.id, email: r.email, username: r.username, role: r.role,
    isMember: r.is_member, memberPlan: r.member_plan,
    memberExpiresAt: r.member_expires_at?.toISOString() ?? null,
    displayName: r.display_name, bio: r.bio, status: r.status, authSource: r.auth_source,
    firstSeenAt: r.first_seen_at.toISOString(), lastSeenAt: r.last_seen_at.toISOString(),
  };
}

function registerUserRoutes(app: Hono) {
  app.get("/api/v1/admin/users", async (c) => {
    const { q, limit, offset } = pageOf(c);
    const status = (c.req.query("status") ?? "").trim();
    const member = (c.req.query("member") ?? "").trim();
    const where: string[] = []; const params: unknown[] = [];
    if (q) {
      params.push(`%${q}%`);
      const n = params.length;
      where.push(`(email ILIKE $${n} OR display_name ILIKE $${n} OR username ILIKE $${n})`);
    }
    if (status) {
      params.push(status);
      where.push(`status = $${params.length}`);
    }
    if (member === "1" || member === "0") {
      params.push(member === "1");
      where.push(`is_member = $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const [total] = await queryStrict<{ count: string }>(
      `SELECT count(*) AS count FROM app_user ${whereSql}`, params);
    const rows = await queryStrict<RawUser>(
      `SELECT slug AS id,email,username,role,is_member,member_plan,member_expires_at,
              display_name,bio,status,auth_source,first_seen_at,last_seen_at
         FROM app_user ${whereSql}
        ORDER BY last_seen_at DESC
        LIMIT ${limit} OFFSET ${offset}`, params);
    return c.json({ total: Number(total?.count ?? 0), users: rows.map(toUserView) });
  });

  /** 只允许改这三样：身份与会员是中转站的权威字段，改了必漂。 */
  app.put("/api/v1/admin/users/:id", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{ displayName?: unknown; bio?: unknown; status?: unknown }>().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: { code: "INVALID_INPUT", message: "请求体必须是 JSON 对象。" } }, 400);
    if (body.status !== undefined && body.status !== "active" && body.status !== "suspended") {
      // 停用值走库里的既有约定 app_user_status_check：active / suspended。
      return c.json({ error: { code: "INVALID_INPUT", message: "状态只支持 active / suspended。" } }, 400);
    }
    if ([body.displayName, body.bio].some((v) => v !== undefined && typeof v !== "string")) {
      return c.json({ error: { code: "INVALID_INPUT", message: "昵称与简介必须是文本。" } }, 400);
    }
    const rows = await queryStrict<RawUser>(
      `UPDATE app_user SET
         display_name = COALESCE($2, display_name),
         bio          = COALESCE($3, bio),
         status       = COALESCE($4, status),
         updated_at   = now()
       WHERE slug = $1
       RETURNING slug AS id,email,username,role,is_member,member_plan,member_expires_at,
                 display_name,bio,status,auth_source,first_seen_at,last_seen_at`,
      [id, body.displayName ?? null, body.bio ?? null, body.status ?? null],
    );
    if (!rows[0]) return c.json({ error: { code: "NOT_FOUND", message: "用户不存在。" } }, 404);
    return c.json({ ok: true, user: toUserView(rows[0]) });
  });
}

/* ══════════════ 作品（查 + 改 + 软删/彻底删） ══════════════ */

const BOOK_STATUSES = new Set(["incubating", "outlining", "active", "paused", "completed", "dropped"]);

interface RawBookRow {
  id: string; title: string; genre: string; status: string; creation_mode: string;
  target_chapters: number; chapter_word_count: number;
  owner_user_id: string | null; created_at: Date; updated_at: Date;
}

function registerBookRoutes(app: Hono, deps: RouteDeps) {
  app.get("/api/v1/admin/books", async (c) => {
    const { q, limit, offset } = pageOf(c);
    const status = (c.req.query("status") ?? "").trim();
    const owner = (c.req.query("owner") ?? "").trim();
    const where: string[] = []; const params: unknown[] = [];
    if (q) {
      params.push(`%${q}%`);
      where.push(`title ILIKE $${params.length}`);
    }
    if (status) {
      params.push(status);
      where.push(`status = $${params.length}`);
    }
    if (owner) {
      // 按属主搜：属主只有 id，邮箱/用户名在 app_user，子查询解析（禁 JOIN 裁决，用 IN 子查询）。
      params.push(`%${owner}%`);
      const n = params.length;
      where.push(`owner_user_id IN (SELECT slug FROM app_user WHERE email ILIKE $${n} OR username ILIKE $${n} OR display_name ILIKE $${n})`);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const [total] = await queryStrict<{ count: string }>(
      `SELECT count(*) AS count FROM book ${whereSql}`, params);
    const rows = await queryStrict<RawBookRow>(
      `SELECT slug AS id,title,genre,status,creation_mode,target_chapters,chapter_word_count,
              owner_user_id,created_at,updated_at
         FROM book ${whereSql}
        ORDER BY updated_at DESC
        LIMIT ${limit} OFFSET ${offset}`, params);
    // 禁 JOIN：实际字数与属主邮箱各查各的，按 book_id / user id 内存拼装。
    const ids = rows.map((r) => r.id);
    const words = ids.length
      ? await queryStrict<{ book_id: string; words: string }>(
          `SELECT book_id, COALESCE(SUM(word_count),0) AS words FROM book_chapter
            WHERE book_id = ANY($1::text[]) GROUP BY book_id`, [ids])
      : [];
    const wordsByBook = new Map(words.map((w) => [w.book_id, Number(w.words)]));
    const { owners } = await ownerDirectory(rows.map((r) => r.owner_user_id));
    return c.json({
      total: Number(total?.count ?? 0),
      books: rows.map((r) => ({
        id: r.id, title: r.title, genre: r.genre, status: r.status,
        creationMode: r.creation_mode, targetChapters: r.target_chapters,
        chapterWordCount: r.chapter_word_count,
        wordsWritten: wordsByBook.get(r.id) ?? 0,
        ownerUserId: r.owner_user_id, ownerEmail: owners[r.owner_user_id ?? ""]?.email ?? null,
        createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
      })),
    });
  });

  /** 列投影是 config 的投影——管理端改字段必须连 config 一起改，否则下次保存会把管理端改的东西冲掉。 */
  app.put("/api/v1/admin/books/:id", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: { code: "INVALID_BOOK_ID", message: `Invalid book id: ${id}` } }, 400);
    const body = await c.req.json<{
      title?: unknown; genre?: unknown; status?: unknown;
      targetChapters?: unknown; chapterWordCount?: unknown;
    }>().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: { code: "INVALID_INPUT", message: "请求体必须是 JSON 对象。" } }, 400);
    if ([body.title, body.genre].some(v => v !== undefined && typeof v !== "string")
      || [body.targetChapters, body.chapterWordCount].some(v => v !== undefined && (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1))) {
      return c.json({ error: { code: "INVALID_INPUT", message: "书名与题材必须是文本，章节数与每章字数必须是正整数。" } }, 400);
    }
    if (body.status !== undefined && !BOOK_STATUSES.has(String(body.status))) {
      return c.json({ error: { code: "INVALID_INPUT", message: `状态只支持：${[...BOOK_STATUSES].join("/")}` } }, 400);
    }
    const row = await readBook(id);
    if (!row) return c.json({ error: { code: "NOT_FOUND", message: "作品不存在。" } }, 404);
    const config: Record<string, unknown> = { ...row.config, id: row.id };
    if (body.title !== undefined) config.title = String(body.title);
    if (body.genre !== undefined) config.genre = String(body.genre);
    if (body.status !== undefined) config.status = String(body.status);
    if (body.targetChapters !== undefined) config.targetChapters = Number(body.targetChapters);
    if (body.chapterWordCount !== undefined) config.chapterWordCount = Number(body.chapterWordCount);
    const saved = await saveBook(config, row.ownerUserId);
    return c.json({
      ok: true,
      book: { id: saved.id, title: saved.title, genre: saved.genre, status: saved.status, updatedAt: saved.updatedAt },
    });
  });

  /** 彻底删除：与 C 端删书同一条链，外加平台登记行清理。不可恢复。 */
  app.delete("/api/v1/admin/books/:id", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: { code: "INVALID_BOOK_ID", message: `Invalid book id: ${id}` } }, 400);
    if (await hasManagedDeconstruction(id)) return manageRecordResponse(c, id, "purge");
    const removed = await hardDeleteBookWithArtifacts(id, deps);
    return c.json({ ok: true, ...removed });
  });
}

/* ══════════════ 拆书记录（复用 C 端生命周期服务） ══════════════ */

async function manageRecordResponse(c: Context, slug: string, action: "trash" | "restore" | "purge") {
  const { userId } = await identityOf(c);
  try {
    await manageDeconstructionRecord(slug, action, { userId, admin: true });
    return c.json({ ok: true });
  } catch (error) {
    if (error instanceof DeconstructionRecordError) return c.json({ error: { code: "RECORD_ACTION_REJECTED", message: error.message } }, error.status);
    throw error;
  }
}

interface RawCatalogRow {
  slug: string; title: string; author: string | null;
  deconstruction_status: string; stage: string;
  stage_done: number; stage_total: number;
  paused_at: Date | null; created_at: Date; updated_at: Date | null;
}

function registerDeconstructionRoutes(app: Hono, deps: RouteDeps) {
  app.get("/api/v1/admin/deconstruction-records", async (c) => {
    const { q, limit, offset } = pageOf(c);
    const status = (c.req.query("status") ?? "").trim();
    const where: string[] = ["stage <> 'pending'"]; const params: unknown[] = [];
    where.push(c.req.query("deleted") === "true"
      ? "EXISTS(SELECT 1 FROM deconstruction_record_lifecycle l WHERE l.slug=book_catalog.slug AND l.deleted_at IS NOT NULL)"
      : "NOT EXISTS(SELECT 1 FROM deconstruction_record_lifecycle l WHERE l.slug=book_catalog.slug AND l.deleted_at IS NOT NULL)");
    if (q) {
      params.push(`%${q}%`);
      where.push(`(slug ILIKE $${params.length} OR title ILIKE $${params.length})`);
    }
    if (status) {
      params.push(status);
      where.push(`deconstruction_status = $${params.length}`);
    }
    const owner = (c.req.query("owner") ?? "").trim();
    if (owner) {
      // 按属主搜：拆书目录无属主字段，属主与上面 ownerBySlug 同源（book / tianwang_source / asset 三处），
      // 经 app_user 解析邮箱/用户名/昵称，三处任一命中即算。
      params.push(`%${owner}%`);
      const n = params.length;
      const userMatch = `(SELECT slug FROM app_user WHERE email ILIKE $${n} OR username ILIKE $${n} OR display_name ILIKE $${n})`;
      where.push(`(EXISTS(SELECT 1 FROM book b WHERE b.slug = book_catalog.slug AND b.owner_user_id IN ${userMatch})` +
        ` OR EXISTS(SELECT 1 FROM tianwang_source s WHERE s.source_id = book_catalog.slug AND s.owner_user_id IN ${userMatch})` +
        ` OR EXISTS(SELECT 1 FROM asset a WHERE a.type='book' AND a.slug = book_catalog.slug AND a.creator_user_id IN ${userMatch}))`);
    }
    const whereSql = `WHERE ${where.join(" AND ")}`;
    const [total] = await queryStrict<{ count: string }>(
      `SELECT count(*) AS count FROM book_catalog ${whereSql}`, params);
    const rows = await queryStrict<RawCatalogRow>(
      `SELECT slug,title,author,deconstruction_status,stage,stage_done,stage_total,
              paused_at,created_at,updated_at
         FROM book_catalog ${whereSql}
        ORDER BY updated_at DESC NULLS LAST
        LIMIT ${limit} OFFSET ${offset}`, params);
    const slugs = rows.map((r) => r.slug);
    // 禁 JOIN：属主按三条归属链各查各的（与 DECONSTRUCTION_OWNER_SQL 同一语义），内存拼装。
    const bookOwners = slugs.length ? await queryStrict<{ id: string; owner_user_id: string | null }>(
      `SELECT slug AS id, owner_user_id FROM book WHERE slug = ANY($1::text[])`, [slugs]) : [];
    const sourceOwners = slugs.length ? await queryStrict<{ source_id: string; owner_user_id: string | null }>(
      `SELECT source_id, owner_user_id FROM tianwang_source WHERE source_id = ANY($1::text[])`, [slugs]) : [];
    const assetOwners = slugs.length ? await queryStrict<{ slug: string; creator_user_id: string | null }>(
      `SELECT slug, creator_user_id FROM asset WHERE type='book' AND slug = ANY($1::text[])`, [slugs]) : [];
    const ownerBySlug = new Map<string, string | null>();
    for (const r of bookOwners) if (r.owner_user_id) ownerBySlug.set(r.id, r.owner_user_id);
    for (const r of sourceOwners) if (r.owner_user_id && !ownerBySlug.has(r.source_id)) ownerBySlug.set(r.source_id, r.owner_user_id);
    for (const r of assetOwners) if (r.creator_user_id && !ownerBySlug.has(r.slug)) ownerBySlug.set(r.slug, r.creator_user_id);
    const { owners } = await ownerDirectory([...ownerBySlug.values()]);
    return c.json({
      total: Number(total?.count ?? 0),
      records: rows.map((r) => {
        const ownerUserId = ownerBySlug.get(r.slug) ?? null;
        const partial = r.paused_at !== null && r.stage_done > 0 && r.stage_total > 0;
        return {
          slug: r.slug, title: r.title, author: r.author ?? "",
          deconstructionStatus: r.deconstruction_status, stage: r.stage,
          stageDone: r.stage_done, stageTotal: r.stage_total,
          paused: r.paused_at !== null,
          percent: partial ? Math.round((r.stage_done / r.stage_total) * 100)
            : r.deconstruction_status === "ready" ? 100 : 0,
          ownerUserId, ownerEmail: owners[ownerUserId ?? ""]?.email ?? null,
          createdAt: r.created_at.toISOString(), updatedAt: r.updated_at?.toISOString() ?? null,
        };
      }),
    });
  });

  app.post("/api/v1/admin/deconstruction-records/:slug/trash", c => manageRecordResponse(c, c.req.param("slug"), "trash"));
  app.post("/api/v1/admin/deconstruction-records/:slug/restore", c => manageRecordResponse(c, c.req.param("slug"), "restore"));

  /** 相同保全规则，仅操作者权限不同。 */
  app.delete("/api/v1/admin/deconstruction-records/:slug", async (c) => {
    const slug = c.req.param("slug");
    if (!isSafeBookId(slug)) return c.json({ error: { code: "INVALID_BOOK_ID", message: "无效的拆书标识。" } }, 400);
    return manageRecordResponse(c, slug, "purge");
  });
}

/* ══════════════ 彻底删除：书 + 拆书登记 + 资产 + 图谱 ══════════════ */

interface RouteDeps {
  readonly root: string;
  readonly getEngine: () => Promise<{ graphBuilder: { removeBookGraph(id: string): Promise<unknown> } }>;
  readonly broadcast?: (event: string, data: unknown) => void;
}

/**
 * 书及其全部子数据的彻底清理。三类子数据各有出处：
 *   - 门面 `books/<id>`：book 行 + 章节索引 + 对象存储正文（与 C 端删书同链）；
 *   - 平台登记行：拆书目录、智能体绑定、提示词选择、会话聊天、模板资产（禁外键，
 *     子表必须显式删——049 之后没有级联）；
 *   - Neo4j 图谱：只删书自己的节点与边，保留全局固定资产（本体/流派/模板）。
 */
async function hardDeleteBookWithArtifacts(
  id: string,
  deps: RouteDeps,
): Promise<{ removedBook: boolean; removedSource: boolean }> {
  const book = await readBook(id);
  // 书 id 即书名，可能含中文——母本登记只收 ASCII id（要拼对象存储键），
  // id 不合法 ⇒ 按构造就不可能有母本登记行，直接视为无母本，别让校验异常炸掉整条删除链。
  const source = isValidSourceId(id) ? await readSourceRow(id) : null;
  let removedSource = false;

  // ① 会话解绑：书没了不能拖死绑定的会话（与 C 端删书同款，单会话失败不阻塞）。
  if (book) {
    try {
      const sessions = await listBookSessions(deps.root, id);
      await Promise.all(sessions.map(async (session) => {
        try {
          const seq = await nextTranscriptSeq(deps.root, session.sessionId);
          await appendTranscriptEvent(deps.root, {
            type: "session_metadata_updated",
            version: 1, sessionId: session.sessionId, seq,
            timestamp: Date.now(), bookId: null, updatedAt: Date.now(),
          });
        } catch { /* 单个会话解绑失败不阻塞删书 */ }
      }));
    } catch { /* 无会话或磁盘不可读：继续删库里的部分 */ }
  }

  // ② 上传母本（扫榜/上传拆书的"原书"）：登记行 + 对象存储正文一起清。
  if (source) {
    await deleteSourceRow(id);
    try {
      const keys = await listObjectKeys(`tianwang/sources/${id}/`);
      await deleteObjects(keys.map((k) => k.key));
    } catch { /* 对象存储不可用：登记行已删，残留由下次清理处理 */ }
    removedSource = true;
  }

  // ③ 门面删书：book 行 + book_chapter + 对象存储（正文/设定/封面文件）。
  if (book) {
    const { bookFs } = await import("@skoob/core");
    // 必须传绝对路径：splitPath 认绝对路径里的 books/<id> 段，
    // 相对路径会静默走回真 fs（删了个不存在的目录，库里一行没动）。
    await bookFs.rm(join(deps.root, "books", id), { recursive: true, force: true });
  }

  // ④ 平台登记行：全部单表显式删（禁外键，没有级联兜底）。
  await queryStrict(`DELETE FROM book_catalog WHERE slug = $1`, [id]);
  await queryStrict(`DELETE FROM agent_book WHERE book_id = $1`, [id]);
  await queryStrict(`DELETE FROM book_prompt_selection WHERE book_id = $1`, [id]);
  await queryStrict(`DELETE FROM book_prompt_task_selection WHERE book_id = $1`, [id]);
  await queryStrict(`DELETE FROM book_source_topic WHERE book_id = $1`, [id]);
  await queryStrict(`DELETE FROM book_write_lock WHERE book_id = $1`, [id]);
  await queryStrict(`DELETE FROM user_assistant_book WHERE book_id = $1`, [id]);
  const chatSessions = await queryStrict<{ id: string }>(
    `SELECT id::text AS id FROM chat_session WHERE book_id = $1`, [id]);
  if (chatSessions.length > 0) {
    const ids = chatSessions.map((s) => s.id);
    await queryStrict(`DELETE FROM chat_read_state WHERE session_id = ANY($1::bigint[])`, [ids]);
    await queryStrict(`DELETE FROM chat_message WHERE session_id = ANY($1::bigint[])`, [ids]);
    await queryStrict(`DELETE FROM chat_participant WHERE session_id = ANY($1::bigint[])`, [ids]);
    await queryStrict(`DELETE FROM chat_session WHERE book_id = $1`, [id]);
  }
  // 模板资产与其子表：先查 id，子表按 asset_id 显式删，最后删主行。
  const assets = await queryStrict<{ id: string }>(
    `SELECT id::text AS id FROM asset WHERE type='book' AND (slug = $1 OR graph_id = $1)`, [id]);
  for (const asset of assets) {
    await queryStrict(`DELETE FROM asset_version WHERE asset_id = $1`, [asset.id]);
    await queryStrict(`DELETE FROM asset_content WHERE asset_id = $1`, [asset.id]);
    await queryStrict(`DELETE FROM asset_usage WHERE asset_id = $1`, [asset.id]);
    await queryStrict(`DELETE FROM asset_contribution WHERE asset_id = $1`, [asset.id]);
    await queryStrict(`DELETE FROM user_asset_subscription WHERE asset_id = $1`, [asset.id]);
    await queryStrict(`DELETE FROM asset WHERE id = $1`, [asset.id]);
  }

  // ⑤ 图谱：删书自己的节点与关联，保留全局固定资产。图谱不可用不阻塞删书。
  try {
    const engine = await deps.getEngine();
    await engine.graphBuilder.removeBookGraph(id);
  } catch { /* 图谱残留由下次清理/手动处理（与 C 端删书同款容忍） */ }

  deps.broadcast?.("book:deleted", { bookId: id });
  return { removedBook: book !== null, removedSource };
}

/* ══════════════ 注册入口 ══════════════ */

export function registerAdminPlatformRoutes(
  app: Hono,
  deps: RouteDeps,
): void {
  // 管理员专属：内置管理员邮箱名单，或平台侧验过 skoob:admin 的若依令牌。
  app.use("/api/v1/admin/*", platformAdminOnly);
  registerUserRoutes(app);
  registerBookRoutes(app, deps);
  registerDeconstructionRoutes(app, deps);
}
