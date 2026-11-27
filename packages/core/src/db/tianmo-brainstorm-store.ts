/**
 * 天魔脑洞 —— 热点 → 聚合同题 → AI 脑洞卡 → 引用创作 的存储。
 *
 * 设计（与运营策略对齐）：
 *   - 采集/聚合在后台任务落库，前端只读现成数据；
 *   - 脑洞卡每日预生成（batch_date 批次），运营可置顶；
 *   - 淘汰是**标记**不是删除：status='expired' 前端不再展示，
 *     数据保留作转化漏斗分析（曝光→点击→引用→成书）；
 *   - used ≥ 1 的卡（有人引用它建了书）永不淘汰。
 */
import { createHash } from "node:crypto";
import { queryStrict } from "./pool.js";

/** 聚合热点稳定 id：标题归一化哈希。采集落库与批任务共用，同题不换键。 */
export function tianmoTopicIdForTitle(title: string): string {
  const normalized = title.replace(/\s+/gu, "").toLowerCase();
  return `topic-${createHash("sha256").update(normalized).digest("hex").slice(0, 20)}`;
}

/* ── 聚合同题（采集时落库） ── */

export interface TianmoTopicInput {
  readonly id: string;
  readonly title: string;
  readonly platforms: ReadonlyArray<string>;
  readonly sampleUrl?: string;
  readonly bestRank?: number;
}

/** 采集/聚合后合并落库：同 id 更新标题/平台/热度并推 last_seen_at。 */
export async function upsertTianmoTopics(items: ReadonlyArray<TianmoTopicInput & { heatScore: number }>): Promise<void> {
  for (const item of items) {
    await queryStrict(
      `INSERT INTO tianmo_topic (slug, title, platforms, platform_count, best_rank, heat_score, sample_url)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (slug) DO UPDATE SET
         title = EXCLUDED.title,
         platforms = EXCLUDED.platforms,
         platform_count = EXCLUDED.platform_count,
         best_rank = LEAST(COALESCE(tianmo_topic.best_rank, EXCLUDED.best_rank), COALESCE(EXCLUDED.best_rank, tianmo_topic.best_rank)),
         heat_score = GREATEST(tianmo_topic.heat_score, EXCLUDED.heat_score),
         sample_url = COALESCE(tianmo_topic.sample_url, EXCLUDED.sample_url),
         last_seen_at = now()`,
      [item.id, item.title, [...item.platforms], item.platforms.length,
        item.bestRank ?? null, item.heatScore, item.sampleUrl ?? null],
    );
  }
}

/**
 * 封榜后把快照条目归并进聚合主题表（tianmo_topic）。
 * 同题跨平台合并：platforms 数组并集、best_rank 取最优、heat = 平台数×100−最优名次。
 */
export async function upsertBrainstormTopicsFromSnapshots(
  snapshots: ReadonlyArray<{ readonly boardId: string; readonly items: ReadonlyArray<Record<string, unknown>> }>,
): Promise<number> {
  let merged = 0;
  for (const snap of snapshots) {
    for (const raw of snap.items) {
      const title = typeof raw.title === "string" ? raw.title : "";
      if (!title.trim()) continue;
      const id = tianmoTopicIdForTitle(title);
      const rank = typeof raw.rank === "number" ? raw.rank : null;
      const url = typeof raw.url === "string" ? raw.url : null;
      await queryStrict(
        `INSERT INTO tianmo_topic (slug, title, platforms, platform_count, best_rank, sample_url)
         VALUES ($1,$2,ARRAY[$3]::text[],1,$4,$5)
         ON CONFLICT (slug) DO UPDATE SET
           platforms = (SELECT array_agg(DISTINCT p) FROM unnest(tianmo_topic.platforms || EXCLUDED.platforms) AS p),
           platform_count = (SELECT count(DISTINCT p) FROM unnest(tianmo_topic.platforms || EXCLUDED.platforms) AS p),
           best_rank = LEAST(COALESCE(tianmo_topic.best_rank, EXCLUDED.best_rank), COALESCE(EXCLUDED.best_rank, tianmo_topic.best_rank)),
           sample_url = COALESCE(tianmo_topic.sample_url, EXCLUDED.sample_url),
           last_seen_at = now()`,
        [id, title, [snap.boardId], rank, url],
      );
      merged += 1;
    }
  }
  return merged;
}

/**
 * 当日还没生成过脑洞卡的、热度最高的聚合热点（排除已有卡的）。
 * 单表查询（全库禁 JOIN，用户裁决 2026-09-09）：先查热点，再按 ID/原标题查已出卡的，应用层排除。
 */
export async function listHotTopicsWithoutCard(
  date: string, limit: number, isEligible: (title: string) => boolean = () => true,
): Promise<ReadonlyArray<{ id: string; title: string; platformCount: number; heatScore: number; sampleUrl: string | null }>> {
  type Topic = { id: string; title: string; platformCount: number; heatScore: number; sampleUrl: string | null };
  const candidates: Topic[] = [];
  const pageSize = 100;
  // 先去重与筛选再计入候选数；前排旧热点不能挡住后续新热点。
  for (let offset = 0; candidates.length < limit; offset += pageSize) {
    const topics = await queryStrict<Topic>(
      `SELECT t.slug AS id, t.title, t.platform_count AS "platformCount", t.heat_score AS "heatScore", t.sample_url AS "sampleUrl"
         FROM tianmo_topic t
        WHERE t.last_seen_at >= $1::date - INTERVAL '3 days'
        ORDER BY t.platform_count DESC, t.heat_score DESC, t.best_rank ASC NULLS LAST, t.slug
        LIMIT $2 OFFSET $3`,
      [date, pageSize, offset],
    );
    if (topics.length === 0) break;
    const used = await queryStrict<{ topic_id: string | null; original_title: string | null }>(
      `SELECT topic_id, original_title FROM tianmo_brainstorm_card
        WHERE topic_id = ANY($1::text[]) OR original_title = ANY($2::text[])`,
      [topics.map(topic => topic.id), topics.map(topic => topic.title)],
    );
    const usedKeys = new Set(used.flatMap(row => [row.topic_id, row.original_title]));
    candidates.push(...topics.filter(topic => !usedKeys.has(topic.id) && !usedKeys.has(topic.title) && isEligible(topic.title)).slice(0, limit - candidates.length));
    if (topics.length < pageSize) break;
  }
  return candidates;
}

/* ── 脑洞卡 ── */

export interface BrainstormCardInput {
  readonly id: string;
  readonly topicId: string;
  readonly batchDate: string;
  readonly originalTitle: string;
  readonly originalUrl: string | null;
  /** 书名（小说名风格，v2 生成要素）。 */
  readonly title: string;
  readonly genre: string;
  /** 小说式简介（v2 生成要素，150-250字；老卡可能为空）。 */
  readonly synopsis?: string | null;
  readonly coreConflict: string;
  readonly protagonist: string;
  readonly premise: string;
  readonly fullPlan: unknown;
}

export async function insertBrainstormCards(date: string, cards: ReadonlyArray<BrainstormCardInput>): Promise<void> {
  for (const card of cards) {
    await queryStrict(
      `INSERT INTO tianmo_brainstorm_card
         (slug, topic_id, batch_date, original_title, original_url,
          title, genre, synopsis, core_conflict, protagonist, premise, full_plan)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [card.id, card.topicId, date, card.originalTitle, card.originalUrl,
        card.title, card.genre, card.synopsis?.trim() || null, card.coreConflict, card.protagonist, card.premise,
        JSON.stringify(card.fullPlan ?? {})],
    );
  }
}

export interface BrainstormCardRow {
  readonly id: string;
  readonly topicId: string;
  readonly batchDate: string;
  readonly originalTitle: string;
  readonly originalUrl: string | null;
  readonly title: string;
  readonly genre: string;
  readonly coreConflict: string;
  readonly protagonist: string;
  readonly premise: string;
  /** 小说式简介（v2 生成要素；老卡为空时前端回退 premise）。 */
  readonly synopsis: string | null;
  readonly imageUrl: string | null;
  /** 生成时的完整要素（v3 起含 factions/locations/rules/triggers），Case 弹窗读。 */
  readonly fullPlan: unknown;
  readonly strategyLabel: string | null;
  readonly pinned: boolean;
  readonly status: string;
  readonly impressionCount: number;
  readonly clickCount: number;
  readonly usedCount: number;
  readonly createdAt: string;
}

function brainstormCardColumns(summary = false): string {
  return `slug AS id, topic_id AS "topicId",
            to_char(batch_date,'YYYY-MM-DD') AS "batchDate",
            original_title AS "originalTitle", original_url AS "originalUrl",
            title, genre, core_conflict AS "coreConflict", protagonist, premise,
            ${summary ? "left(synopsis, 240) AS synopsis" : "synopsis"},
            image_url AS "imageUrl",
            ${summary ? "NULL" : "full_plan"} AS "fullPlan",
            full_plan->>'strategyLabel' AS "strategyLabel",
            pinned, status,
            impression_count AS "impressionCount",
            click_count AS "clickCount",
            used_count AS "usedCount",
            to_char(created_at,'YYYY-MM-DD"T"HH24:MI:SSOF') AS "createdAt"
`;
}

export async function getBrainstormCard(id: string): Promise<BrainstormCardRow | null> {
  const rows = await queryStrict<BrainstormCardRow>(
    `SELECT ${brainstormCardColumns()} FROM tianmo_brainstorm_card WHERE slug=$1`, [id]);
  return rows[0] ?? null;
}

/** 展示列表：生成时间优先，热度其次；轨道可包含全部历史生成记录。 */
export async function listActiveBrainstormCards(limit = 50, options: { after?: string; includeHistory?: boolean; summary?: boolean } = {}): Promise<BrainstormCardRow[]> {
  const cursor = options.after ? (await queryStrict<{ at: string; heat: number; id: string }>(
    `SELECT created_at::text AS at, click_count AS heat, slug AS id FROM tianmo_brainstorm_card WHERE slug = $1`,
    [options.after],
  ))[0] : undefined;
  if (options.after && !cursor) return [];
  return queryStrict(
    `SELECT ${brainstormCardColumns(options.summary)}
       FROM tianmo_brainstorm_card
      WHERE ${options.includeHistory ? "TRUE" : "status IN ('active','proven')"}
        ${cursor ? "AND (created_at, click_count, slug) < ($2::timestamptz, $3::integer, $4::text)" : ""}
      ORDER BY created_at DESC, click_count DESC, slug DESC
      LIMIT $1`,
    cursor ? [limit, cursor.at, cursor.heat, cursor.id] : [limit],
  );
}

export async function brainstormBatchExistsForDate(date: string): Promise<boolean> {
  const rows = await queryStrict<{ exists: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM tianmo_brainstorm_card WHERE batch_date = $1) AS exists`,
    [date],
  );
  return Boolean(rows[0]?.exists);
}

/** 当日已生成的卡数（含后来被淘汰的——日上限按生成量计，不是按存活量）。 */
export async function countBrainstormCardsForDate(date: string): Promise<number> {
  const rows = await queryStrict<{ count: string }>(
    `SELECT count(*) AS count FROM tianmo_brainstorm_card WHERE batch_date = $1`,
    [date],
  );
  return Number(rows[0]?.count ?? 0);
}

/** 配图异步生成完成/失败后回填；失败时调用方不回填（前端走占位）。 */
export async function setBrainstormCardImage(cardId: string, imageUrl: string): Promise<void> {
  await queryStrict(
    `UPDATE tianmo_brainstorm_card SET image_url = $2 WHERE slug = $1`,
    [cardId, imageUrl],
  );
}

/* ── 埋点与计数 ── */

export async function recordBrainstormEvents(
  events: ReadonlyArray<{
    readonly cardId: string;
    readonly type: "impression" | "click";
    readonly visitorId: string | null;
    readonly userId: string | null;
  }>,
): Promise<void> {
  for (const e of events) {
    await queryStrict(
      `INSERT INTO tianmo_card_event (card_id, event_type, visitor_id, user_id)
       VALUES ($1,$2,$3,$4)`,
      [e.cardId, e.type, e.visitorId, e.userId],
    );
    if (e.type === "impression") {
      await queryStrict(`UPDATE tianmo_brainstorm_card SET impression_count = impression_count + 1 WHERE slug = $1`, [e.cardId]);
    } else {
      await queryStrict(`UPDATE tianmo_brainstorm_card SET click_count = click_count + 1 WHERE slug = $1`, [e.cardId]);
    }
  }
}

/* ── 引用创作：书 ↔ 热点关联 ── */

/**
 * 「用这个开写」的落地：写书↔热点关联、used_count +1、卡片转 proven
 * （有人真拿它写出书 = 被验证的素材，永不淘汰）。
 * 已有关联的书幂等返回，不重复计数。
 */
export async function associateBookWithBrainstormCard(input: {
  readonly bookId: string;
  readonly cardId: string;
  readonly userId: string | null;
}): Promise<boolean> {
  const cardRows = await queryStrict<{
    topic_id: string; original_url: string | null; original_title: string; status: string;
  }>(
    `SELECT topic_id, original_url, original_title, status FROM tianmo_brainstorm_card WHERE slug = $1`,
    [input.cardId],
  );
  const card = cardRows[0];
  if (!card) return false;

  await queryStrict(
    `INSERT INTO book_source_topic (book_id, card_id, topic_id, original_url, original_title, user_id)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (book_id) DO NOTHING`,
    [input.bookId, input.cardId, card.topic_id, card.original_url, card.original_title, input.userId],
  );
  await queryStrict(
    `UPDATE tianmo_brainstorm_card
        SET used_count = used_count + 1, status = 'proven'
      WHERE slug = $1 AND status <> 'proven'`,
    [input.cardId],
  );
  await queryStrict(
    `INSERT INTO tianmo_card_event (card_id, event_type, user_id)
     SELECT $1, 'use', $2 WHERE $2 IS NOT NULL OR true`,
    [input.cardId, input.userId],
  );
  return true;
}

export async function bookSourceTopicForBook(bookId: string): Promise<{
  cardId: string; topicId: string | null; originalUrl: string | null; originalTitle: string | null;
} | null> {
  const rows = await queryStrict<{
    card_id: string; topic_id: string | null; original_url: string | null; original_title: string | null;
  }>(
    `SELECT card_id, topic_id, original_url, original_title FROM book_source_topic WHERE book_id = $1`,
    [bookId],
  );
  const row = rows[0];
  return row
    ? { cardId: row.card_id, topicId: row.topic_id, originalUrl: row.original_url, originalTitle: row.original_title }
    : null;
}

/* ── 淘汰评估（每日批任务调用） ── */

export interface EvictionCandidate {
  readonly id: string;
  readonly interestRate: number;   // 去重点击人数 / 去重曝光人数
  readonly recentClicks: number;   // 近 7 天点击
  readonly usedCount: number;      // 有人引用 → 永不淘汰
}

/** 未引用、未置顶、超过保护期的 active 卡的转化指标。 */
export async function listEvictionCandidates(protectionDays: number): Promise<ReadonlyArray<EvictionCandidate>> {
  return queryStrict(
    `SELECT c.slug AS id,
            (SELECT count(DISTINCT e.visitor_id) FROM tianmo_card_event e
              WHERE e.card_id = c.slug AND e.event_type = 'click')::float
            / GREATEST((SELECT count(DISTINCT e.visitor_id) FROM tianmo_card_event e
              WHERE e.card_id = c.slug AND e.event_type = 'impression'), 1)::float AS "interestRate",
            (SELECT count(*) FROM tianmo_card_event e
              WHERE e.card_id = c.slug AND e.event_type = 'click'
                AND e.created_at >= now() - INTERVAL '7 days') AS "recentClicks",
            COALESCE(c.used_count, 0) AS "usedCount"
       FROM tianmo_brainstorm_card c
      WHERE c.status = 'active'
        AND COALESCE(c.pinned, false) = false
        AND c.created_at < now() - make_interval(days => $1)`,
    [protectionDays],
  );
}

export async function markBrainstormCardsExpired(cardIds: ReadonlyArray<string>, reason: string): Promise<void> {
  if (cardIds.length === 0) return;
  await queryStrict(
    `UPDATE tianmo_brainstorm_card
        SET status = 'expired', expire_reason = $2
      WHERE slug = ANY($1) AND status = 'active'`,
    [cardIds, reason],
  );
}

/* ── 热点条目落库（采集管线写侧，迁移 043/044） ── */

export interface HotItemUpsert {
  readonly boardId: string;
  readonly boardName: string;
  readonly title: string;
  readonly url: string;
  readonly rank: number;
  /** 平台原始条目全字段（heat/heatLabel/summary…），读侧原样还原。 */
  readonly payload?: unknown;
  /** 榜单领域（迁移 056）：fiction 网文不进同题聚合/脑洞消费（用户裁决 2026-09-10）。 */
  readonly domain?: "fiction" | "news";
}

/**
 * 一轮采集的全部条目落库：条目进 tianmo_hot_item，同题归并进 tianmo_topic
 * （platforms 数组并集、best_rank 取最优）。脑洞消费频道从这两张表选候选。
 * 网文条目（domain=fiction）只落条目表：脑洞是新闻热点的消费语义，
 * 网文榜走热点榜直出 + 扫榜分析，混进聚合会污染脑洞卡。
 */
export async function persistHotItems(items: ReadonlyArray<HotItemUpsert>): Promise<void> {
  for (const item of items) {
    const domain = item.domain ?? "news";
    const topicId = tianmoTopicIdForTitle(item.title);
    if (domain === "news") {
      await queryStrict(
        `INSERT INTO tianmo_topic (slug, title, platforms, platform_count, best_rank, sample_url)
         VALUES ($1,$2,ARRAY[$3]::text[],1,$4,$5)
         ON CONFLICT (slug) DO UPDATE SET
           platforms = (SELECT array_agg(DISTINCT p) FROM unnest(tianmo_topic.platforms || EXCLUDED.platforms) AS p),
           platform_count = (SELECT count(DISTINCT p) FROM unnest(tianmo_topic.platforms || EXCLUDED.platforms) AS p),
           best_rank = LEAST(COALESCE(tianmo_topic.best_rank, EXCLUDED.best_rank), COALESCE(EXCLUDED.best_rank, tianmo_topic.best_rank)),
           last_seen_at = now()`,
        [topicId, item.title, [item.boardName], item.rank, item.url],
      );
    }
    await queryStrict(
      `INSERT INTO tianmo_hot_item (slug, topic_id, board_id, platform, title, url, rank, payload, domain)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (slug) DO UPDATE SET
         rank = EXCLUDED.rank, payload = EXCLUDED.payload, last_seen_at = now()`,
      [`${item.boardId}-${topicId}`, topicId, item.boardId,
        item.boardName, item.title, item.url, item.rank,
        item.payload === undefined ? null : JSON.stringify(item.payload), domain],
    );
  }
}

