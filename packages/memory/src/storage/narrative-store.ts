/**
 * 叙事记忆的存储——时间性事实 / 章摘要 / 伏笔，进 Postgres。
 *
 * 替代 `<bookDir>/story/memory.db`（node:sqlite 直开真文件）。那条路的两个死穴：
 * 换台机器啥都没有；互动影游往里写的角色动机/声线没有重建路径，丢了就是丢了。
 *
 * 按 (domain, domain_id) 分域：`book/<bookId>` 是写书侧的加速索引
 * （权威在经门面的 markdown/JSON，随时可以覆盖重建）；`film/<projectId>`
 * 是互动影游的角色档案，业务数据。
 *
 * 查询形状与原 SQLite 版逐条对应（见 state/memory-db.ts），迁移只动存储，
 * 不动检索语义。
 */
export type MemoryQuery = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

export type MemoryDomain = "book" | "film";

export interface MemoryFact {
  readonly id: number;
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly validFromChapter: number;
  readonly validUntilChapter: number | null;
  readonly sourceChapter: number;
}

export interface NewMemoryFact {
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly validFromChapter: number;
  readonly validUntilChapter: number | null;
  readonly sourceChapter: number;
}

export interface MemorySummary {
  readonly chapter: number;
  readonly title: string;
  readonly characters: string;
  readonly events: string;
  readonly stateChanges: string;
  readonly hookActivity: string;
  readonly mood: string;
  readonly chapterType: string;
}

export interface MemoryHook {
  readonly hookId: string;
  readonly startChapter: number;
  readonly type: string;
  readonly status: string;
  readonly lastAdvancedChapter: number;
  readonly expectedPayoff: string;
  readonly payoffTiming: string;
  readonly notes: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

interface FactRow {
  id: string | number; subject: string; predicate: string; object: string;
  valid_from_chapter: number; valid_until_chapter: number | null; source_chapter: number;
}

function toFact(r: FactRow): MemoryFact {
  return {
    id: Number(r.id), subject: r.subject, predicate: r.predicate, object: r.object,
    validFromChapter: r.valid_from_chapter, validUntilChapter: r.valid_until_chapter,
    sourceChapter: r.source_chapter,
  };
}

const FACT_SELECT = `
  id, subject, predicate, object,
  valid_from_chapter AS "valid_from_chapter",
  valid_until_chapter AS "valid_until_chapter",
  source_chapter AS "source_chapter"`;

const SUMMARY_SELECT = `
  chapter, title, characters, events,
  state_changes AS "stateChanges",
  hook_activity AS "hookActivity",
  mood, chapter_type AS "chapterType"`;

const HOOK_SELECT = `
  hook_id AS "hookId", start_chapter AS "startChapter", type, status,
  last_advanced_chapter AS "lastAdvancedChapter",
  expected_payoff AS "expectedPayoff",
  payoff_timing AS "payoffTiming", notes,
  coalesce(meta, '{}'::jsonb) AS meta`;

/* ── 事实（时间性） ── */

export function createNarrativeStore(queryStrict: MemoryQuery) {
async function insertMemoryFact(
  domain: MemoryDomain, domainId: string, fact: NewMemoryFact,
): Promise<number> {
  const rows = await queryStrict<{ id: string | number }>(
    `INSERT INTO memory_fact (domain, domain_id, subject, predicate, object, valid_from_chapter, valid_until_chapter, source_chapter)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [domain, domainId, fact.subject, fact.predicate, fact.object,
      fact.validFromChapter, fact.validUntilChapter, fact.sourceChapter],
  );
  return Number(rows[0]!.id);
}

async function invalidateMemoryFact(
  domain: MemoryDomain, domainId: string, id: number, untilChapter: number,
): Promise<void> {
  await queryStrict(
    `UPDATE memory_fact SET valid_until_chapter = $4
      WHERE domain = $1 AND domain_id = $2 AND id = $3`,
    [domain, domainId, id, untilChapter],
  );
}

async function currentMemoryFacts(domain: MemoryDomain, domainId: string): Promise<MemoryFact[]> {
  const rows = await queryStrict<FactRow>(
    `SELECT ${FACT_SELECT} FROM memory_fact
      WHERE domain = $1 AND domain_id = $2 AND valid_until_chapter IS NULL
      ORDER BY subject, predicate`,
    [domain, domainId],
  );
  return rows.map(toFact);
}

async function memoryFactsAt(domain: MemoryDomain, domainId: string, subject: string, chapter: number): Promise<MemoryFact[]> {
  const rows = await queryStrict<FactRow>(
    `SELECT ${FACT_SELECT} FROM memory_fact
      WHERE domain = $1 AND domain_id = $2 AND subject = $3
        AND valid_from_chapter <= $4
        AND (valid_until_chapter IS NULL OR valid_until_chapter > $4)
      ORDER BY predicate`,
    [domain, domainId, subject, chapter],
  );
  return rows.map(toFact);
}

async function memoryFactHistory(domain: MemoryDomain, domainId: string, subject: string): Promise<MemoryFact[]> {
  const rows = await queryStrict<FactRow>(
    `SELECT ${FACT_SELECT} FROM memory_fact
      WHERE domain = $1 AND domain_id = $2 AND subject = $3
      ORDER BY valid_from_chapter`,
    [domain, domainId, subject],
  );
  return rows.map(toFact);
}

async function memoryFactsByPredicate(domain: MemoryDomain, domainId: string, predicate: string): Promise<MemoryFact[]> {
  const rows = await queryStrict<FactRow>(
    `SELECT ${FACT_SELECT} FROM memory_fact
      WHERE domain = $1 AND domain_id = $2 AND predicate = $3 AND valid_until_chapter IS NULL
      ORDER BY subject`,
    [domain, domainId, predicate],
  );
  return rows.map(toFact);
}

async function memoryFactsForCharacters(
  domain: MemoryDomain, domainId: string, names: ReadonlyArray<string>,
): Promise<MemoryFact[]> {
  if (names.length === 0) return [];
  const rows = await queryStrict<FactRow>(
    `SELECT ${FACT_SELECT} FROM memory_fact
      WHERE domain = $1 AND domain_id = $2
        AND subject = ANY($3) AND valid_until_chapter IS NULL
      ORDER BY subject, predicate`,
    [domain, domainId, [...names]],
  );
  return rows.map(toFact);
}

/**
 * 事实增量同步的原子落库：失效打戳 + 插入在**一条语句**里完成（CTE），
 * 不需要显式事务也不会出现「删了一半 / 插了一半」的中间态。
 * 打戳只作用于仍然有效的行（valid_until_chapter IS NULL），并发重复打戳是幂等的。
 * 不做任何物理删除（与 governance 无删除政策一致）。
 */
async function applyMemoryFactChanges(
  domain: MemoryDomain,
  domainId: string,
  invalidations: ReadonlyArray<{ readonly id: number; readonly untilChapter: number }>,
  inserts: ReadonlyArray<NewMemoryFact>,
): Promise<{ invalidated: number; inserted: number }> {
  if (!invalidations.length && !inserts.length) return { invalidated: 0, inserted: 0 };
  const rows = await queryStrict<{ invalidated: string | number; inserted: string | number }>(
    `WITH inv AS (
       UPDATE memory_fact m SET valid_until_chapter = x.until_chapter
         FROM jsonb_to_recordset($3::jsonb) AS x(id bigint, until_chapter integer)
        WHERE m.domain = $1 AND m.domain_id = $2 AND m.id = x.id AND m.valid_until_chapter IS NULL
       RETURNING m.id
     ), ins AS (
       INSERT INTO memory_fact (domain, domain_id, subject, predicate, object, valid_from_chapter, valid_until_chapter, source_chapter)
       SELECT $1, $2, x.subject, x.predicate, x.object, x.valid_from_chapter, x.valid_until_chapter, x.source_chapter
         FROM jsonb_to_recordset($4::jsonb) AS x(subject text, predicate text, object text,
              valid_from_chapter integer, valid_until_chapter integer, source_chapter integer)
       RETURNING id
     )
     SELECT (SELECT count(*) FROM inv) AS invalidated, (SELECT count(*) FROM ins) AS inserted`,
    [
      domain,
      domainId,
      JSON.stringify(invalidations.map(change => ({ id: change.id, until_chapter: change.untilChapter }))),
      JSON.stringify(inserts.map(fact => ({
        subject: fact.subject,
        predicate: fact.predicate,
        object: fact.object,
        valid_from_chapter: fact.validFromChapter,
        valid_until_chapter: fact.validUntilChapter,
        source_chapter: fact.sourceChapter,
      }))),
    ],
  );
  return { invalidated: Number(rows[0]?.invalidated ?? 0), inserted: Number(rows[0]?.inserted ?? 0) };
}

/** 某章时点有效的全部事实（双时间轴取值；评测金标按章截断用）。 */
async function memoryAllFactsAt(domain: MemoryDomain, domainId: string, chapter: number): Promise<MemoryFact[]> {
  const rows = await queryStrict<FactRow>(
    `SELECT ${FACT_SELECT} FROM memory_fact
      WHERE domain = $1 AND domain_id = $2
        AND valid_from_chapter <= $3
        AND (valid_until_chapter IS NULL OR valid_until_chapter > $3)
      ORDER BY subject, predicate`,
    [domain, domainId, chapter],
  );
  return rows.map(toFact);
}

async function clearMemoryFacts(domain: MemoryDomain, domainId: string): Promise<void> {
  await queryStrict(
    `DELETE FROM memory_fact WHERE domain = $1 AND domain_id = $2`,
    [domain, domainId],
  );
}

/* ── 章摘要 ── */

async function upsertMemorySummary(domain: MemoryDomain, domainId: string, summary: MemorySummary): Promise<void> {
  await queryStrict(
    `INSERT INTO memory_summary (domain, domain_id, chapter, title, characters, events, state_changes, hook_activity, mood, chapter_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (domain, domain_id, chapter) DO UPDATE SET
       title = EXCLUDED.title, characters = EXCLUDED.characters, events = EXCLUDED.events,
       state_changes = EXCLUDED.state_changes, hook_activity = EXCLUDED.hook_activity,
       mood = EXCLUDED.mood, chapter_type = EXCLUDED.chapter_type`,
    [domain, domainId, summary.chapter, summary.title, summary.characters, summary.events,
      summary.stateChanges, summary.hookActivity, summary.mood, summary.chapterType],
  );
}

async function clearMemorySummaries(domain: MemoryDomain, domainId: string): Promise<void> {
  await queryStrict(
    `DELETE FROM memory_summary WHERE domain = $1 AND domain_id = $2`,
    [domain, domainId],
  );
}

async function memorySummaries(domain: MemoryDomain, domainId: string, fromChapter: number, toChapter: number): Promise<MemorySummary[]> {
  return queryStrict(
    `SELECT ${SUMMARY_SELECT} FROM memory_summary
      WHERE domain = $1 AND domain_id = $2 AND chapter >= $3 AND chapter <= $4
      ORDER BY chapter`,
    [domain, domainId, fromChapter, toChapter],
  );
}

async function memorySummariesByCharacters(
  domain: MemoryDomain, domainId: string, names: ReadonlyArray<string>,
): Promise<MemorySummary[]> {
  if (names.length === 0) return [];
  return queryStrict(
    `SELECT ${SUMMARY_SELECT} FROM memory_summary
      WHERE domain = $1 AND domain_id = $2
        AND (${names.map((_, i) => `characters LIKE $${i + 3}`).join(" OR ")})
      ORDER BY chapter`,
    [domain, domainId, ...names.map((n) => `%${n}%`)],
  );
}

async function memoryChapterCount(domain: MemoryDomain, domainId: string): Promise<number> {
  const rows = await queryStrict<{ count: string }>(
    `SELECT count(*)::text AS count FROM memory_summary WHERE domain = $1 AND domain_id = $2`,
    [domain, domainId],
  );
  return Number(rows[0]?.count ?? 0);
}

async function recentMemorySummaries(domain: MemoryDomain, domainId: string, count: number): Promise<MemorySummary[]> {
  return queryStrict(
    `SELECT ${SUMMARY_SELECT} FROM memory_summary
      WHERE domain = $1 AND domain_id = $2
      ORDER BY chapter DESC LIMIT $3`,
    [domain, domainId, count],
  );
}

/* ── 伏笔 ── */

async function upsertMemoryHook(domain: MemoryDomain, domainId: string, hook: MemoryHook): Promise<void> {
  await queryStrict(
    `INSERT INTO memory_hook (domain, domain_id, hook_id, start_chapter, type, status, last_advanced_chapter, expected_payoff, payoff_timing, notes, meta)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
     ON CONFLICT (domain, domain_id, hook_id) DO UPDATE SET
       start_chapter = EXCLUDED.start_chapter, type = EXCLUDED.type, status = EXCLUDED.status,
       last_advanced_chapter = EXCLUDED.last_advanced_chapter, expected_payoff = EXCLUDED.expected_payoff,
       payoff_timing = EXCLUDED.payoff_timing, notes = EXCLUDED.notes, meta = EXCLUDED.meta`,
    [domain, domainId, hook.hookId, hook.startChapter, hook.type, hook.status,
      hook.lastAdvancedChapter, hook.expectedPayoff, hook.payoffTiming, hook.notes, JSON.stringify(hook.meta ?? {})],
  );
}

async function clearMemoryHooks(domain: MemoryDomain, domainId: string): Promise<void> {
  await queryStrict(
    `DELETE FROM memory_hook WHERE domain = $1 AND domain_id = $2`,
    [domain, domainId],
  );
}

/** Keep the evidence used for adaptation when the current hook projection moves on. */
async function recordMemoryHookVersions(domain: MemoryDomain, domainId: string, chapter: number,
  hooks: ReadonlyArray<Pick<MemoryHook, "hookId" | "startChapter" | "status" | "type" | "expectedPayoff" | "notes">>): Promise<void> {
  const states = hooks.map(({hookId, startChapter, type, status, expectedPayoff, notes}) =>
    ({ hookId, state: {startChapter, type, status, expectedPayoff, notes} }));
  await queryStrict(`WITH prior AS (
    SELECT DISTINCT ON (hook_id) hook_id, state FROM memory_hook_version
    WHERE domain=$1 AND domain_id=$2 AND effective_chapter <= $3
    ORDER BY hook_id, effective_chapter DESC
  ), incoming AS (
    SELECT item->>'hookId' AS hook_id, item->'state' AS state FROM jsonb_array_elements($4::jsonb) item
  )
  INSERT INTO memory_hook_version(domain, domain_id, hook_id, effective_chapter, state)
  SELECT $1,$2,hook_id,$3,incoming.state FROM prior FULL JOIN incoming USING (hook_id)
  WHERE incoming.state IS DISTINCT FROM prior.state
  ON CONFLICT(domain,domain_id,hook_id,effective_chapter) DO UPDATE SET state=EXCLUDED.state`,
    [domain,domainId,chapter,JSON.stringify(states)]);
}

/** Open revisions that were actually in effect during at least one requested chapter. */
async function memoryHookVersions(domain: MemoryDomain, domainId: string, start: number, end: number) {
  return queryStrict<{ hookId: string; startChapter: number; type: string; expectedPayoff: string; notes: string; validFrom: number; validUntil: number | null }>(
    `WITH revisions AS (
      SELECT hook_id, state, effective_chapter,
        lead(effective_chapter) OVER (PARTITION BY hook_id ORDER BY effective_chapter)-1 AS until
      FROM memory_hook_version WHERE domain=$1 AND domain_id=$2 AND effective_chapter <= $4
    )
    SELECT hook_id AS "hookId", (state->>'startChapter')::integer AS "startChapter", state->>'type' AS type,
      state->>'expectedPayoff' AS "expectedPayoff", state->>'notes' AS notes, effective_chapter AS "validFrom", until AS "validUntil"
    FROM revisions WHERE state IS NOT NULL AND (until IS NULL OR until >= $3)
      AND (state->>'startChapter')::integer <= $4 AND lower(state->>'status') NOT IN ('resolved','closed','done','已回收','已解决')
    ORDER BY effective_chapter DESC, hook_id`, [domain,domainId,start,end]);
}

async function activeMemoryHooks(domain: MemoryDomain, domainId: string): Promise<MemoryHook[]> {
  return queryStrict(
    `SELECT ${HOOK_SELECT} FROM memory_hook
      WHERE domain = $1 AND domain_id = $2
        AND lower(status) NOT IN ('resolved', 'closed', '已回收', '已解决')
      ORDER BY last_advanced_chapter DESC, start_chapter DESC, hook_id ASC`,
    [domain, domainId],
  );
}

return { insertMemoryFact, invalidateMemoryFact, currentMemoryFacts, memoryFactsAt, memoryFactHistory, memoryFactsByPredicate, memoryFactsForCharacters, applyMemoryFactChanges, memoryAllFactsAt, clearMemoryFacts, upsertMemorySummary, clearMemorySummaries, memorySummaries, memorySummariesByCharacters, memoryChapterCount, recentMemorySummaries, upsertMemoryHook, clearMemoryHooks, activeMemoryHooks, recordMemoryHookVersions, memoryHookVersions };
}
export type NarrativeStore = ReturnType<typeof createNarrativeStore>;

/** 指定业务域的叙事记忆整体清除（作品删除级联用）；SQL 唯一住在本包，调用方传事务连接（治理 P1-2 收口）。 */
export async function purgeNarrativeDomain(
  db: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  domain: MemoryDomain,
  domainId: string,
): Promise<void> {
  for (const table of ["memory_fact", "memory_summary", "memory_hook", "memory_hook_version"]) {
    await db.query(`DELETE FROM ${table} WHERE domain=$1 AND domain_id=$2`, [domain, domainId]);
  }
}
