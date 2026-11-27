/**
 * 天工检测结果缓存（迁移 100）。平台功能按平台属主计费，同一文本在同一配置下重复检测
 * 不再重复调用模型；配置任一项变化（审校模型、打分模型/标定、检测层、分段版本）即换 key。
 */
import { createHash } from "node:crypto";
import { queryStrict } from "@skoob/core/db";

const TTL_DAYS = 7;
/** 结果结构或融合规则变化时递增，旧缓存自然失效。 */
const CACHE_SCHEMA = "verdict-cache-v1";

export function verdictCacheKey(parts: {
  readonly content: string;
  readonly language: string | null | undefined;
  readonly layers: ReadonlyArray<string>;
  readonly judgeModel: string | null;
  readonly scorerFingerprint: string | null;
  readonly hasStyleKey: boolean;
  readonly segmentationVersion: string | number;
}): string {
  return createHash("sha256").update(JSON.stringify([
    CACHE_SCHEMA,
    createHash("sha256").update(parts.content).digest("hex"),
    parts.language ?? null,
    [...parts.layers].sort(),
    parts.judgeModel,
    parts.scorerFingerprint,
    parts.hasStyleKey,
    String(parts.segmentationVersion),
  ])).digest("hex");
}

/** 朱雀检测的缓存键：只由文本决定（网关按 token 计费，同一文本不重复烧额度）。 */
export function zhuqueCacheKey(content: string): string {
  return createHash("sha256").update(JSON.stringify([
    "zhuque-cache-v1",
    createHash("sha256").update(content).digest("hex"),
  ])).digest("hex");
}

export async function readVerdictCache(key: string): Promise<Record<string, unknown> | null> {
  const rows = await queryStrict<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM deai_verdict_cache WHERE cache_key = $1 AND created_at > now() - make_interval(days => $2)`,
    [key, TTL_DAYS],
  );
  return rows[0]?.payload ?? null;
}

export async function writeVerdictCache(key: string, payload: unknown): Promise<void> {
  await queryStrict(
    `INSERT INTO deai_verdict_cache (cache_key, payload, created_at) VALUES ($1, $2, now())
     ON CONFLICT (cache_key) DO UPDATE SET payload = EXCLUDED.payload, created_at = now()`,
    [key, JSON.stringify(payload)],
  );
}
