/**
 * 天魔扫榜报告缓存（迁移 101）。key 含样本全文与所用模型：榜单每 2 小时刷新，
 * 数据一变 key 就变；不同模型各自缓存，不把低档模型的报告给高档模型的用户。
 */
import { createHash } from "node:crypto";
import { queryStrict } from "@skoob/core/db";

const TTL_HOURS = 24;
const CACHE_SCHEMA = "scan-cache-v1";

export function scanCacheKey(parts: {
  readonly mode: string; readonly platform: string; readonly boardIds: ReadonlyArray<string>;
  readonly samples: string; readonly qualityNotes: ReadonlyArray<string>; readonly model: string;
}): string {
  return createHash("sha256").update(JSON.stringify([
    CACHE_SCHEMA, parts.mode, parts.platform, [...parts.boardIds].sort(),
    createHash("sha256").update(parts.samples).digest("hex"), parts.qualityNotes, parts.model,
  ])).digest("hex");
}

export async function readScanCache(key: string): Promise<{ report: Record<string, unknown>; topics: ReadonlyArray<Record<string, unknown>> } | null> {
  const rows = await queryStrict<{ report: Record<string, unknown>; topics: ReadonlyArray<Record<string, unknown>> }>(
    `SELECT report, topics FROM tianmo_scan_cache WHERE cache_key = $1 AND created_at > now() - make_interval(hours => $2)`,
    [key, TTL_HOURS],
  );
  return rows[0] ?? null;
}

export async function writeScanCache(key: string, report: unknown, topics: unknown): Promise<void> {
  await queryStrict(
    `INSERT INTO tianmo_scan_cache (cache_key, report, topics, created_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (cache_key) DO UPDATE SET report = EXCLUDED.report, topics = EXCLUDED.topics, created_at = now()`,
    [key, JSON.stringify(report), JSON.stringify(topics)],
  );
}
