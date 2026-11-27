import { skillCatalogGroup, type SkillCatalogGroup, type SkillClassification, type SkillPresentation } from "@skoob/engine-contracts";
/**
 * 资产登记与使用计量。
 *
 * 「写完一本书 → 沉淀成资产 → 被别人复用 → 创作者得收益」这条链的账本。
 * 知识本体仍在图谱（`graph_id` 指过去），这里只记业务事实：谁上传的、
 * 公开与否、审核到哪一步、被谁用了多少次。
 *
 * 所有函数在数据库不可用时都安全降级（见 {@link query}）——资产平台是增量
 * 能力，它挂了不能连累写书。
 */
import { query, queryStrict, getPool } from "./pool.js";
import { skillTaxonomy, writeSkillTaxonomy } from "./skill-taxonomy.js";
import type { CreativeStyleDimension, CreativeStyleOutputModality } from "../creative-styles/creative-styles.js";

/**
 * 资产类型。
 *
 * ⚠️ 与数据库的 `asset_type_check` **必须逐字对应**（见迁移 031）。
 * 只改一边的后果是静默的：违反 CHECK 的写入被 query() 的降级吞掉，
 * 调用方看到的是「登记成功但查不到」，日志里一个字都没有。
 */
export type AssetType =
  | "book"
  | "genre"
  | "agent"
  | "setting"
  | "team"
  /** 作家档案。线上早有数据，迁移 031 才把它补进约束与类型。 */
  | "author"
  /** 技能。内容存 asset_content，订阅关系在 user_asset_subscription。 */
  | "skill"
  /** 提示词模板（迁移 051 并入：书名简介/大纲/文风…，subtype 区分功能）。 */
  | "prompt_template"
  /** 生成策略（迁移 051 并入：脑洞策略的路由配置）。 */
  | "strategy"
  /** Short-drama / motion-comic production methods, stored as versioned asset manifests. */
  | "production_workflow"
  /** Reusable voice identity and recordings, distinct from provider voice IDs and rendered audio. */
  | "voice_template";
export type AssetVisibility = "private" | "unlisted" | "public";
export type AssetReviewStatus = "pending" | "approved" | "rejected";
export type UsageContext = "create_book" | "deconstruct_ref" | "api_call";
/**
 * 专家团分型：''= 非团资产；builtin=平台工具团（六师创作团/拆书专家团）；
 * custom=（预留）用户自建团。作品专家团不需要它——type='book' 本身就是。
 */
export type TeamKind = "" | "builtin" | "custom";

export interface AssetRecord extends SkillClassification {
  readonly outputModalities?: ReadonlyArray<CreativeStyleOutputModality>;
  readonly styleDimensions?: ReadonlyArray<CreativeStyleDimension>;
  readonly themeIds?: ReadonlyArray<string>;
  readonly visualFamilies?: ReadonlyArray<string>;
  readonly presentation?: SkillPresentation;
  readonly id: string;
  readonly type: AssetType;
  readonly slug: string;
  readonly title: string;
  readonly author: string | null;
  readonly creatorUserId: string | null;
  readonly creatorName: string | null;
  readonly visibility: AssetVisibility;
  readonly reviewStatus: AssetReviewStatus;
  readonly graphId: string | null;
  readonly priceYuan?: number;
  readonly blobKey: string | null;
  readonly summary: string;
  readonly tags: ReadonlyArray<string>;
  readonly version: number;
  readonly createdAt: string;
  /** 专家团分型（type='team' 时有值：builtin/custom）。 */
  readonly teamKind?: TeamKind;
  /** 被使用次数（列表查询时带上，用于热度排序）。 */
  readonly usageCount?: number;
  /**
   * 成员数（专家团）/ 智能体数（拆书资产）。
   *
   * 列一直在写，读却没映射出来——模板页显示「0 位专家」，而库里其实是 8。
   */
  readonly agentCount: number;
  /** 封面在对象存储的键；空串表示没设。 */
  readonly coverKey: string;
  readonly catalogGroup?: SkillCatalogGroup;
}

interface AssetRow {
  output_modalities?: CreativeStyleOutputModality[] | null;
  style_dimensions?: CreativeStyleDimension[] | null;
  theme_ids?: string[] | null;
  visual_families?: string[] | null;
  creation_domains?: import("@skoob/engine-contracts").SkillCreationDomain[];
  application_scenes?: import("@skoob/engine-contracts").SkillApplicationScene[];
  presentation?: SkillPresentation;
  catalog_group?: SkillCatalogGroup;
  agent_count?: number | string;
  cover_key?: string;
  unlock_price_yuan?: string;
  id: string; type: AssetType; slug: string; title: string; author: string | null;
  creator_user_id: string | null; creator_name: string | null;
  visibility: AssetVisibility; review_status: AssetReviewStatus;
  graph_id: string | null; blob_key: string | null; summary: string;
  tags: string[]; version: number; created_at: Date | string;
  team_kind?: TeamKind;
  usage_count?: string | number;
}

function toRecord(r: AssetRow): AssetRecord {
  return {
    id: String(r.id), type: r.type, slug: r.slug, title: r.title, author: r.author, ...(r.type === "skill" ? skillTaxonomy(r) : {}),
    outputModalities: r.output_modalities ?? [], styleDimensions: r.style_dimensions ?? [],
    themeIds: r.theme_ids ?? [], visualFamilies: r.visual_families ?? [],
    creatorUserId: r.creator_user_id, creatorName: r.creator_name,
    visibility: r.visibility, reviewStatus: r.review_status,
    graphId: r.graph_id, blobKey: r.blob_key, summary: r.summary,
    tags: r.tags ?? [], version: r.version,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    agentCount: Number(r.agent_count ?? 0),
    coverKey: r.cover_key ?? "",
    ...(r.catalog_group ? { catalogGroup: r.catalog_group } : {}),
    ...(r.type === "book" ? { priceYuan: Number(r.unlock_price_yuan ?? 0) } : {}),
    ...(r.team_kind ? { teamKind: r.team_kind } : {}),
    ...(r.usage_count !== undefined ? { usageCount: Number(r.usage_count) } : {}),
  };
}

/** 资产平台是否可用（未配数据库时前端应隐藏上传入口，而不是让用户点了报错）。 */
export function isAssetRegistryEnabled(): boolean {
  return getPool() !== null;
}

/**
 * 登记 / 更新资产。
 *
 * 同一创作者重复上传同一 slug 走 UPSERT 并**递增版本号**：拆书重跑一次是新版本，
 * 已经引用了旧版的书不受影响（引用方记的是 version）。
 */
export async function registerAsset(input: {
  readonly type: AssetType;
  readonly slug: string;
  readonly title: string;
  readonly author?: string;
  readonly creatorUserId?: string;
  readonly creatorName?: string;
  readonly visibility?: AssetVisibility;
  readonly graphId?: string;
  readonly blobKey?: string;
  readonly summary?: string;
  readonly tags?: ReadonlyArray<string>;
  /** 专家团分型（type='team' 时给 'builtin'/'custom'）。 */
  readonly teamKind?: TeamKind;
  /**
   * 审核状态。默认 'pending'——用户上传的东西必须过审，版权是红线。
   *
   * **只有内置资产**（随代码发布的流派、专家团）才该直接给 'approved'：
   * 它们不是谁上传的，没有版权问题，也没人去点那个审核按钮。不给的话
   * 它们会卡在 pending，而 listAssets 默认只列 approved——模板页就是空的。
   */
  readonly reviewStatus?: "pending" | "approved" | "rejected";
  /** 功能子分类（提示词模板的 书名简介/大纲/文风；策略的 brainstorm…）。 */
  readonly subtype?: string;
  readonly catalogGroup?: SkillCatalogGroup;
  readonly creationDomains?: SkillClassification["creationDomains"];
  readonly applicationScenes?: SkillClassification["applicationScenes"];
  readonly presentation?: SkillPresentation;
  /** 来源：user（默认）/builtin（内置随代码发布）/pipeline（管线生成）。 */
  readonly source?: string;
  /** Pipeline refreshes preserve a user's existing publication choice. */
  readonly preserveVisibility?: boolean;
}): Promise<AssetRecord | null> {
  /**
   * 冲突目标随资产类型不同。
   *
   * book 是**唯一性资产**：slug 全局唯一（`asset_book_slug_unique` 是
   * `(slug) WHERE type = 'book'` 的部分索引）；其余是多样性资产，按
   * `(type, slug, creator_user_id)` 唯一。
   *
   * 用后者去推断前者推断不到，冲突时直接抛「duplicate key」——而 query()
   * 是降级返回空数组的，于是**静默**变成 assetId=null：重新拆同一本书、
   * 或补一次登记，资产就登记不上，书目从此关联不到资产。
   */
  const conflictTarget = input.type === "book"
    ? "(slug) WHERE type = 'book'"
    : input.creatorUserId == null
      ? "(type, slug) WHERE creator_user_id IS NULL"
      : "(type, slug, creator_user_id)";
  const rows = await query<AssetRow>(
    `INSERT INTO asset (type, slug, title, author, creator_user_id, creator_name,
                        visibility, graph_id, blob_key, summary, tags, team_kind,
                        review_status, subtype, source, catalog_group)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$17)
     ON CONFLICT ${conflictTarget} DO UPDATE SET
       title = EXCLUDED.title,
       author = COALESCE(EXCLUDED.author, asset.author),
       visibility = CASE WHEN $16 OR (asset.type='book' AND asset.visibility='public') THEN asset.visibility ELSE EXCLUDED.visibility END,
       graph_id = COALESCE(EXCLUDED.graph_id, asset.graph_id),
       blob_key = COALESCE(EXCLUDED.blob_key, asset.blob_key),
       summary = CASE WHEN EXCLUDED.summary <> '' THEN EXCLUDED.summary ELSE asset.summary END,
       tags = EXCLUDED.tags,
       team_kind = EXCLUDED.team_kind,
       review_status = CASE WHEN $16 THEN asset.review_status ELSE EXCLUDED.review_status END,
       subtype = EXCLUDED.subtype,
       source = EXCLUDED.source,
       catalog_group = CASE WHEN $18 THEN EXCLUDED.catalog_group ELSE COALESCE(NULLIF(asset.catalog_group,''),EXCLUDED.catalog_group) END,
       version = asset.version + 1
     RETURNING *`,
    [
      input.type, input.slug, input.title, input.author ?? null,
      input.creatorUserId ?? (input.type === "book" && input.source === "builtin" ? "system" : null), input.creatorName ?? null,
      input.visibility ?? "private", input.graphId ?? null, input.blobKey ?? null,
      input.summary ?? "", [...(input.tags ?? [])], input.teamKind ?? "",
      input.reviewStatus ?? "pending", input.subtype ?? "", input.source ?? "user",
      input.preserveVisibility ?? false,
      input.type === "skill" ? skillCatalogGroup({ id: input.slug, source: input.source, catalogGroup: input.catalogGroup }) : "",
      input.catalogGroup !== undefined,
    ],
  );
  if (rows[0] && input.type === "skill") {
    await writeSkillTaxonomy({ query: queryStrict }, rows[0].id, input);
    return { ...toRecord(rows[0]), ...(input.creationDomains !== undefined ? { creationDomains: input.creationDomains } : {}), ...(input.applicationScenes !== undefined ? { applicationScenes: input.applicationScenes } : {}), ...(input.presentation !== undefined ? { presentation: input.presentation } : {}) };
  }
  return rows[0] ? toRecord(rows[0]) : null;
}

/**
 * 写/覆盖一个资产的内容文件（asset_content，按 (asset_id, path) 幂等）。
 * 提示词模板、策略 JSON 这类小内容直接进库；超大归档走对象存储（blob_key）。
 */
export async function putAssetContent(
  assetId: string,
  path: string,
  content: string,
): Promise<void> {
  await query(
    `INSERT INTO asset_content (asset_id, path, content, updated_at)
     VALUES ($1,$2,$3,now())
     ON CONFLICT (asset_id, path) DO UPDATE SET content = EXCLUDED.content, updated_at = now()`,
    [assetId, path, content],
  );
}

/**
 * 列出可浏览的资产。
 *
 * 默认只给**公开且审核通过**的——版权是这门生意的红线，未审核的不能出现在
 * 公共列表里。带 creatorUserId 时列该创作者自己的全部（含未审核）。
 */
export async function listAssets(opts: {
  readonly type?: AssetType;
  readonly creatorUserId?: string;
  readonly limit?: number;
} = {}): Promise<ReadonlyArray<AssetRecord>> {
  /*
   * 上界 1000：天王模板有 211 本，模板画廊和封面批处理要的是完整清单，
   * 200 一次拉不完。下界 1 是保护——显式传 0 夹到 1，不猜调用方想要默认值。
   */
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 1000);
  const params: unknown[] = [];
  const where: string[] = [];
  if (opts.creatorUserId) {
    params.push(opts.creatorUserId);
    where.push(`a.creator_user_id = $${params.length}`);
  } else {
    where.push(`a.visibility = 'public' AND (a.type = 'book' OR a.review_status = 'approved')`);
  }
  if (opts.type) {
    params.push(opts.type);
    where.push(`a.type = $${params.length}`);
  }
  // 单表查询 + 应用层拼装（全库禁 JOIN，用户裁决 2026-09-09）：
  // 先取资产，再按 ID 批量取使用次数，内存里按热度排。
  const fetchLimit = Math.min(limit * 10, 5000);
  const rows = await query<AssetRow>(
    `SELECT a.* FROM asset a
      WHERE ${where.join(" AND ")}
      ORDER BY a.created_at DESC
      LIMIT ${fetchLimit}`,
    params,
  );
  const usageCounts = await usageCountsByAsset(rows.map((row) => row.id));
  return rows
    .map((row) => {
      const record = toRecord(row);
      return { ...record, usageCount: usageCounts.get(record.id) ?? 0 };
    })
    .sort((a, b) => (b.usageCount ?? 0) - (a.usageCount ?? 0) || b.createdAt.localeCompare(a.createdAt))
    .slice(0, limit);
}

/** 单表统计：这批资产各自被使用次数（全库禁 JOIN，应用层拼装）。 */
async function usageCountsByAsset(assetIds: ReadonlyArray<string>): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (assetIds.length === 0) return map;
  const rows = await query<{ asset_id: string; count: string }>(
    `SELECT asset_id, count(*) AS count FROM asset_usage WHERE asset_id = ANY($1::bigint[]) GROUP BY asset_id`,
    [assetIds],
  );
  for (const row of rows) map.set(row.asset_id, Number(row.count));
  return map;
}

export async function getAsset(type: AssetType, slug: string): Promise<AssetRecord | null> {
  const rows = await query<AssetRow>(
    `SELECT a.* FROM asset a WHERE a.type = $1 AND a.slug = $2
      ORDER BY a.created_at DESC LIMIT 1`,
    [type, slug],
  );
  if (!rows[0]) return null;
  const record = toRecord(rows[0]);
  const usageCounts = await usageCountsByAsset([rows[0].id]);
  return { ...record, usageCount: usageCounts.get(rows[0].id) ?? 0 };
}

/**
 * 记一次使用。
 *
 * 引用方记的是 asset_id + version：资产后来出了新版本，已经用过的记录仍然
 * 指向当时那一版，分成和溯源才对得上。
 */
export async function recordUsage(input: {
  readonly assetId: string;
  readonly version?: number;
  readonly userId?: string;
  readonly context?: UsageContext;
}): Promise<void> {
  await query(
    `INSERT INTO asset_usage (asset_id, version, user_id, context) VALUES ($1,$2,$3,$4)`,
    [input.assetId, input.version ?? 1, input.userId ?? null, input.context ?? "create_book"],
  );
}

/** 创作者的资产被使用总次数（收益结算的输入，P2 接兑换码）。 */
export async function creatorUsageStats(creatorUserId: string): Promise<{
  readonly assets: number;
  readonly usages: number;
}> {
  // 单表查询 + 应用层拼装（全库禁 JOIN）。
  const assetRows = await query<{ id: string }>(
    `SELECT id FROM asset WHERE creator_user_id = $1`,
    [creatorUserId],
  );
  const usageRows = await query<{ count: string }>(
    `SELECT count(*) AS count FROM asset_usage WHERE asset_id = ANY($1::bigint[])`,
    [assetRows.map((row) => row.id)],
  );
  return { assets: assetRows.length, usages: Number(usageRows[0]?.count ?? 0) };
}

/* ── 平台专家团（内置工具团）登记 ── */

/**
 * 平台工具团的登记内容。成员定义不进 asset 表：
 * 六师在创作流水线（creation-loop）里、拆书师傅在 deconstruction_master 表里，
 * 这里只登记「平台有这样两支工具型专家团」这个事实——让资产层
 * 能把它们和作品专家团（type='book'）区分开、列得出。
 */
const BUILTIN_EXPERT_TEAMS: ReadonlyArray<{
  readonly slug: string; readonly title: string; readonly summary: string;
  readonly tags: ReadonlyArray<string>;
}> = [
  {
    slug: "six-masters",
    title: "六师创作团",
    summary: "写书流水线：每一步产出都依次经过编排、执笔、字数治理、一致性审校、定向修订、落盘结算六道工序。",
    tags: ["写书", "流水线", "内置"],
  },
  {
    slug: "deconstruction-masters",
    title: "拆书专家团",
    summary: "拆书流水线：入库→测绘→立本体→读章纲→并脉络→抽设定→验收，每位师傅做完立刻被回读门禁验收。",
    tags: ["拆书", "流水线", "内置"],
  },
];

/**
 * 启动时把平台工具团登记进资产表（幂等：已存在就跳过，不像 registerAsset
 * 那样每次启动都涨版本号）。返回本次新登记的数量。
 */
export async function seedBuiltinExpertTeams(): Promise<number> {
  if (!isAssetRegistryEnabled()) return 0;
  let seeded = 0;
  for (const team of BUILTIN_EXPERT_TEAMS) {
    const existing = await query<{ id: string }>(
      `SELECT id FROM asset WHERE type = 'team' AND slug = $1 AND creator_user_id = 'system' LIMIT 1`,
      [team.slug],
    );
    if (existing.length > 0) continue;
    // query() 失败会降级成空数组——没 RETURNING 回来就当没登记上，
    // 不许把失败的 INSERT 计成「已登记」。
    const inserted = await query<{ id: string }>(
      `INSERT INTO asset (type, slug, title, creator_user_id, creator_name,
                          visibility, review_status, summary, tags, team_kind)
       VALUES ('team', $1, $2, 'system', '焚决', 'public', 'approved', $3, $4, 'builtin')
       RETURNING id`,
      [team.slug, team.title, team.summary, [...team.tags]],
    );
    if (inserted.length > 0) seeded += 1;
  }
  return seeded;
}

/**
 * 书的专家团资产化（用户裁决 2026-09-09）：写书生成的智能体名册，以书为单位
 * 沉淀为作品专家团资产（type='book' 的既有语义），成员=agent 表该书名册。
 * 幂等：registerAsset 的 UPSERT 保证重复调用只刷新元数据与成员数。
 */
export async function ensureBookExpertTeamAsset(input: {
  readonly bookId: string;
  readonly title: string;
  readonly creatorUserId?: string | null;
  readonly creatorName?: string | null;
}): Promise<void> {
  if (getPool() === null) return;
  const origin = `book:${input.bookId}`;
  const countRows = await query<{ count: string }>(
    "SELECT count(*) AS count FROM agent WHERE origin = $1",
    [origin],
  );
  await registerAsset({
    type: "book",
    slug: input.bookId,
    title: input.title,
    creatorUserId: input.creatorUserId ?? undefined,
    creatorName: input.creatorName ?? undefined,
    visibility: "private",
    reviewStatus: "approved",
    summary: `《${input.title}》作品专家团`,
  });
  const agentCount = Number(countRows[0]?.count ?? 0);
  await query(
    "UPDATE asset SET agent_count = $2 WHERE type = 'book' AND slug = $1",
    [input.bookId, agentCount],
  );
}

/** 启动补登：存量书全部补一次专家团资产登记（幂等）。返回处理的书数。 */
export async function backfillBookExpertTeamAssets(): Promise<number> {
  if (getPool() === null) return 0;
  const books = await query<{ id: string; title: string; owner_user_id: string | null }>(
    "SELECT slug AS id, title, owner_user_id FROM book",
    [],
  );
  for (const b of books) {
    await ensureBookExpertTeamAsset({
      bookId: b.id,
      title: b.title,
      creatorUserId: b.owner_user_id,
    }).catch(() => undefined);
  }
  return books.length;
}
