/**
 * 资产启动缓存 —— 死数据读内存，写库后刷新（用户裁决 2026-09-09）。
 *
 * 服务启动时把 asset 注册表全量 + asset_content 内容载入进程内存；
 * 读取直接查内存（省掉每次请求的 DB 往返），写操作先落库再调用
 * {@link invalidateAssetCache} 全量重载（资产写是低频操作，全量重载足够）。
 * 超大归档（novel-skill.json 等）不在 asset_content 里，仍按 blob_key 从对象存储取。
 */
import { queryStrict } from "./pool.js";
import type { CreativeStyleDimension, CreativeStyleOutputModality } from "../creative-styles/creative-styles.js";

export interface CachedAsset {
  readonly outputModalities?: ReadonlyArray<CreativeStyleOutputModality>;
  readonly styleDimensions?: ReadonlyArray<CreativeStyleDimension>;
  readonly themeIds?: ReadonlyArray<string>;
  readonly visualFamilies?: ReadonlyArray<string>;
  readonly id: string;
  readonly type: string;
  readonly subtype: string;
  readonly source: string;
  readonly catalogGroup?: string;
  readonly slug: string;
  readonly title: string;
  readonly creatorUserId: string | null;
  readonly visibility: string;
  readonly reviewStatus: string;
  readonly tags: ReadonlyArray<string>;
  readonly summary: string;
  readonly agentCount: number;
}

export interface AssetCacheFilter {
  readonly type?: string;
  readonly subtype?: string;
  readonly source?: string;
  readonly enabled?: boolean;
}

let cache: {
  at: number;
  assets: ReadonlyArray<CachedAsset>;
  contents: ReadonlyMap<string, string>;
} | null = null;

const contentKey = (assetId: string, path: string): string => `${assetId}\u0000${path}`;

/** 全量加载（幂等；写后刷新也走这里）。DB 不可用时留空缓存，读方自行兜底。 */
export async function loadAssetCache(): Promise<void> {
  const assets = await queryStrict<CachedAsset & { tags_col: ReadonlyArray<string> | null }>(
    `SELECT id::text AS id, type, subtype, source, catalog_group AS "catalogGroup", slug, title,
            creator_user_id AS "creatorUserId", visibility, review_status AS "reviewStatus",
            output_modalities AS "outputModalities", style_dimensions AS "styleDimensions",
            theme_ids AS "themeIds", visual_families AS "visualFamilies",
            tags AS "tags_col", summary, COALESCE(agent_count, 0) AS "agentCount"
       FROM asset`,
    [],
  ).catch(() => [] as ReadonlyArray<CachedAsset & { tags_col: ReadonlyArray<string> | null }>);
  const contents = await queryStrict<{ asset_id: string; path: string; content: string }>(
    "SELECT asset_id::text AS asset_id, path, content FROM asset_content",
    [],
  ).catch(() => [] as ReadonlyArray<{ asset_id: string; path: string; content: string }>);
  const contentMap = new Map<string, string>();
  for (const row of contents) contentMap.set(contentKey(row.asset_id, row.path), row.content);
  cache = {
    at: Date.now(),
    assets: assets.map((row) => ({ ...row, tags: row.tags_col ?? [], outputModalities: row.outputModalities ?? [],
      styleDimensions: row.styleDimensions ?? [], themeIds: row.themeIds ?? [], visualFamilies: row.visualFamilies ?? [] })),
    contents: contentMap,
  };
}

async function ensureCache(): Promise<ReadonlyArray<CachedAsset>> {
  if (!cache) await loadAssetCache();
  return cache?.assets ?? [];
}

/** 按过滤条件取缓存中的资产（全部满足才命中）。 */
export async function getCachedAssets(filter: AssetCacheFilter = {}): Promise<ReadonlyArray<CachedAsset>> {
  const assets = await ensureCache();
  return assets.filter((asset) =>
    (filter.type === undefined || asset.type === filter.type)
    && (filter.subtype === undefined || asset.subtype === filter.subtype)
    && (filter.source === undefined || asset.source === filter.source)
    && (filter.enabled === undefined
      || (filter.enabled ? asset.visibility === "public" && asset.reviewStatus === "approved" : false)));
}

/** 取资产内容（cache miss 返回 null，调用方自行兜底/直读库）。 */
export async function getCachedContent(assetId: string, path: string): Promise<string | null> {
  if (!cache) await loadAssetCache();
  return cache?.contents.get(contentKey(assetId, path)) ?? null;
}

export function invalidateAssetCache(): void {
  cache = null;
}
