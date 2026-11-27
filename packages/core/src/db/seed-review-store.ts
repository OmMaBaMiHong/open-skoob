/**
 * 天衍种子的作者审阅结论 —— 唯一存储。
 *
 * 替代 `.skoob/tianyan-reviews.db`（SQLite）。审阅是业务事实（谁、什么时候、
 * 批没批），不是某一次仿真的运行中间态，跟 wonderwall 那种「一跑一个库」
 * 不是一类东西 —— 后者留在 SQLite 是对的，这个不是。
 *
 * 顺带修掉一个老形状的毛病：原来每个请求 `new TianyanSeedReviewStore()` 开一个
 * 新的 SQLite 连接、用完 close，而「取已批准的种子」还要先把整表读进内存再过滤。
 * 这里走连接池，过滤交给索引。
 */
import { queryStrict } from "./pool.js";

export interface SeedReviewRecord {
  readonly seed: Record<string, unknown>;
  readonly entityReview: Record<string, unknown>;
  readonly updatedAt: string;
}

interface Row {
  readonly seed: Record<string, unknown>;
  readonly entity_review: Record<string, unknown>;
  readonly updated_at: Date | string;
}

function toRecord(row: Row): SeedReviewRecord {
  return {
    seed: row.seed,
    entityReview: row.entity_review,
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : row.updated_at.toISOString(),
  };
}

/** 读一个字符串字段，形状不对就当空 —— 冗余列只用于过滤，不是真相源。 */
function str(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === "string" ? v : "";
}

export async function saveSeedReview(record: SeedReviewRecord): Promise<SeedReviewRecord> {
  const seedId = str(record.seed, "id");
  if (!seedId) throw new Error("seed.id is required.");
  await queryStrict(
    `INSERT INTO tianyan_seed_review
       (seed_id, seed, entity_review, seed_status, review_status, reviewer, updated_at)
     VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6, $7)
     ON CONFLICT (seed_id) DO UPDATE SET
       seed = EXCLUDED.seed,
       entity_review = EXCLUDED.entity_review,
       seed_status = EXCLUDED.seed_status,
       review_status = EXCLUDED.review_status,
       reviewer = EXCLUDED.reviewer,
       updated_at = EXCLUDED.updated_at`,
    [
      seedId,
      JSON.stringify(record.seed),
      JSON.stringify(record.entityReview),
      str(record.seed, "status"),
      str(record.entityReview, "status"),
      str(record.entityReview, "reviewer"),
      record.updatedAt,
    ],
  );
  return record;
}

export async function readSeedReview(seedId: string): Promise<SeedReviewRecord | null> {
  if (!seedId.trim()) throw new Error("seedId is required.");
  const rows = await queryStrict<Row>(
    "SELECT seed, entity_review, updated_at FROM tianyan_seed_review WHERE seed_id = $1",
    [seedId],
  );
  return rows[0] ? toRecord(rows[0]) : null;
}

export async function listSeedReviews(): Promise<ReadonlyArray<SeedReviewRecord>> {
  const rows = await queryStrict<Row>(
    `SELECT seed, entity_review, updated_at FROM tianyan_seed_review
     ORDER BY updated_at DESC, seed_id ASC`,
    [],
  );
  return rows.map(toRecord);
}

/**
 * 取一个**两侧都批准**的种子。
 *
 * 原来是 `read()` 回来再在 JS 里判两个 status —— 那要求调用方每次都记得判，
 * 漏一次就等于让没过审的种子进了仿真。放进 SQL，索引也用得上。
 */
export async function readApprovedSeed(seedId: string): Promise<Record<string, unknown> | null> {
  const rows = await queryStrict<{ seed: Record<string, unknown> }>(
    `SELECT seed FROM tianyan_seed_review
     WHERE seed_id = $1 AND seed_status = 'approved' AND review_status = 'approved'`,
    [seedId],
  );
  return rows[0]?.seed ?? null;
}
