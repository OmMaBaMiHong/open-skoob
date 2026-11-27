/**
 * 热榜存储 —— 封榜快照 / 关键词订阅榜 / 平台订阅开关。
 *
 * 替代 `.skoob/tianmo-hotboard.db`（SQLite）。
 *
 * 归一化匹配（`rankHistory`）仍在 JS 里做：`normalizeHotboardTitle` 是天魔引擎
 * 的一段规则，搬进 SQL 等于抄第二遍，两边一旦漂移就是「昨天排第几」查不出来
 * 而没人发现。扫描量本来就有上限 —— 快照按平台只留最近 N 条（见 pruneSnapshots）。
 */
import { queryStrict, requirePool } from "./pool.js";

export interface HotboardSnapshotRow {
  readonly boardId: string;
  readonly capturedAt: string;
  readonly status: string;
  readonly items: ReadonlyArray<Record<string, unknown>>;
  /** 榜单领域（fiction 网文 / news 新闻），迁移 056。 */
  readonly domain?: string;
  readonly sampleCount?: number;
}

export interface HotboardKeywordBoardRow {
  readonly id: string;
  readonly name: string;
  readonly keywords: ReadonlyArray<string>;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface HotboardSubscriptionRow {
  readonly boardId: string;
  readonly enabled: boolean;
}

const iso = (v: Date | string): string => (typeof v === "string" ? v : v.toISOString());

/* ── 快照 ── */

interface RawSnapshot {
  readonly board_id: string;
  readonly captured_at: Date | string;
  readonly status: string;
  readonly items: ReadonlyArray<Record<string, unknown>>;
  readonly domain?: string;
  readonly sample_count?: number;
}
const toSnapshot = (r: RawSnapshot): HotboardSnapshotRow => ({
  boardId: r.board_id, capturedAt: iso(r.captured_at), status: r.status, items: r.items ?? [],
  ...(r.domain ? { domain: r.domain } : {}),
  ...(r.sample_count !== undefined ? { sampleCount: r.sample_count } : {}),
});

/**
 * 保留最近 retain 次，并额外保留最近两周每日最新快照，供7天对7天趋势比较。
 *
 * 插入与裁剪在**同一个事务**里：分两次独立跑的话，中间崩了就只插不裁，
 * 而这是个每 10 分钟跑一次的后台任务，堆起来没人会注意到。
 *
 * ⚠️ 不要图省事合成一条 `WITH inserted AS (INSERT …) DELETE …` —— 同一条语句
 * 里所有子句看到的是**同一个数据库快照**，DELETE 的子查询根本看不见刚插入的
 * 那行，结果是稳定多留一条（retain=1 却留下 2 条）。这条被单测钉住了。
 */
export async function saveHotboardSnapshot(
  record: HotboardSnapshotRow,
  retain: number,
): Promise<void> {
  const client = await requirePool().connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO hotboard_snapshot (board_id, captured_at, status, items, domain)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [record.boardId, record.capturedAt, record.status, JSON.stringify(record.items), record.domain ?? "news"],
    );
    await client.query(
      `DELETE FROM hotboard_snapshot
       WHERE board_id = $1 AND id NOT IN (
         SELECT id FROM hotboard_snapshot WHERE board_id = $1 ORDER BY id DESC LIMIT $2
       ) AND id NOT IN (
         SELECT DISTINCT ON ((captured_at AT TIME ZONE 'UTC')::date) id
         FROM hotboard_snapshot WHERE board_id=$1 AND status='success'
           AND captured_at >= $3::timestamptz - interval '14 days'
         ORDER BY (captured_at AT TIME ZONE 'UTC')::date, captured_at DESC, id DESC
       )`,
      [record.boardId, Math.max(retain, 1), record.capturedAt],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** 每个平台最近一次快照。 */
export async function latestHotboardSnapshots(options: { boardIds?: ReadonlyArray<string>; summary?: boolean } = {}): Promise<ReadonlyArray<HotboardSnapshotRow>> {
  if (options.boardIds?.length === 0) return [];
  const rows = await queryStrict<RawSnapshot>(
    `SELECT DISTINCT ON (board_id) board_id, captured_at, status, domain,
       ${options.summary ? "jsonb_array_length(items) AS sample_count, '[]'::jsonb AS items" : "items"}
     FROM hotboard_snapshot
     WHERE ($1::text[] IS NULL OR board_id = ANY($1::text[]))
     ORDER BY board_id, id DESC`,
    [options.boardIds ?? null],
  );
  return rows.map(toSnapshot);
}

/**
 * 近期快照（新的在前），交给调用方做归一化匹配。
 *
 * `boardIds` 空数组与 undefined 意思不同：前者是「一个平台都不要」，后者是
 * 「不限平台」。老实现用 `boardIds && length > 0` 把两者合并了，于是「取消
 * 订阅全部平台」会静默变成「查全部平台」。
 */
export async function recentHotboardSnapshots(
  boardIds?: ReadonlyArray<string>,
): Promise<ReadonlyArray<HotboardSnapshotRow>> {
  if (boardIds && boardIds.length === 0) return [];
  const rows = boardIds
    ? await queryStrict<RawSnapshot>(
      `SELECT board_id, captured_at, status, items, domain FROM hotboard_snapshot
       WHERE board_id = ANY($1::text[]) ORDER BY id DESC`,
      [boardIds],
    )
    : await queryStrict<RawSnapshot>(
      "SELECT board_id, captured_at, status, items, domain FROM hotboard_snapshot ORDER BY id DESC",
      [],
    );
  return rows.map(toSnapshot);
}

/* ── 关键词订阅榜 ── */

interface RawBoard {
  readonly id: string;
  readonly name: string;
  readonly keywords: ReadonlyArray<string>;
  readonly enabled: boolean;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}
const toBoard = (r: RawBoard): HotboardKeywordBoardRow => ({
  id: r.id, name: r.name, keywords: r.keywords ?? [], enabled: r.enabled,
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
});

export async function listKeywordBoards(): Promise<ReadonlyArray<HotboardKeywordBoardRow>> {
  const rows = await queryStrict<RawBoard>(
    "SELECT slug AS id, name, keywords, enabled, created_at, updated_at FROM hotboard_keyword_board ORDER BY created_at DESC",
    [],
  );
  return rows.map(toBoard);
}

export async function createKeywordBoard(input: {
  readonly id: string;
  readonly name: string;
  readonly keywords: ReadonlyArray<string>;
  readonly enabled: boolean;
}): Promise<HotboardKeywordBoardRow> {
  const rows = await queryStrict<RawBoard>(
    `INSERT INTO hotboard_keyword_board (slug, name, keywords, enabled)
     VALUES ($1, $2, $3::jsonb, $4)
     RETURNING slug AS id, name, keywords, enabled, created_at, updated_at`,
    [input.id, input.name, JSON.stringify(input.keywords), input.enabled],
  );
  return toBoard(rows[0]!);
}

/**
 * 改一个已有的榜；**不存在就回 null，不顺手建一个**。
 *
 * 老实现是「upsert，然后比对返回的 id 跟请求的一样不一样」—— 不一样就报 404。
 * 可那时候新行**已经建出来了**：对一个不存在的 id 发 PUT，会在库里留下一个
 * 谁也看不见的孤儿榜，然后告诉调用方「没找到」。
 */
export async function updateKeywordBoard(input: {
  readonly id: string;
  readonly name: string;
  readonly keywords: ReadonlyArray<string>;
  readonly enabled: boolean;
}): Promise<HotboardKeywordBoardRow | null> {
  const rows = await queryStrict<RawBoard>(
    `UPDATE hotboard_keyword_board
     SET name = $2, keywords = $3::jsonb, enabled = $4, updated_at = now()
     WHERE slug = $1
     RETURNING slug AS id, name, keywords, enabled, created_at, updated_at`,
    [input.id, input.name, JSON.stringify(input.keywords), input.enabled],
  );
  return rows[0] ? toBoard(rows[0]) : null;
}

export async function deleteKeywordBoard(id: string): Promise<boolean> {
  const rows = await queryStrict<{ id: string }>(
    "DELETE FROM hotboard_keyword_board WHERE slug = $1 RETURNING slug AS id",
    [id],
  );
  return rows.length > 0;
}

/* ── 平台订阅 ── */

/**
 * 未写入记录的平台**默认启用**（开箱即全量展示/采集），UI 开关写显式 true/false。
 * 热榜页、检索、聚合、每日采集管线全部以此为准。
 */
export async function listHotboardSubscriptions(
  boardIds?: ReadonlyArray<string>,
): Promise<ReadonlyArray<HotboardSubscriptionRow>> {
  const rows = await queryStrict<{ board_id: string; enabled: boolean }>(
    "SELECT board_id, enabled FROM hotboard_board_subscription",
    [],
  );
  const overridden = new Map(rows.map((r) => [r.board_id, r.enabled]));
  const ids = boardIds ?? [...overridden.keys()];
  return ids.map((boardId) => ({ boardId, enabled: overridden.get(boardId) ?? true }));
}

export async function setHotboardSubscription(
  boardId: string,
  enabled: boolean,
): Promise<HotboardSubscriptionRow> {
  await queryStrict(
    `INSERT INTO hotboard_board_subscription (board_id, enabled, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (board_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
    [boardId, enabled],
  );
  return { boardId, enabled };
}
