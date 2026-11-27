/**
 * 资产所有权 —— 谁能改、能不能重复上传、改了算谁的。
 *
 * 一条铁律：**别人的东西永远不能直接改，只能 fork**。
 * fork 出来的那份是 fork 者自己的资产，可以再发布、再被别人 fork，
 * 谱系靠 `forked_from` 串起来。用户改内置流派时不会破坏别人的使用。
 *
 * 两类资产的唯一性规则不同（见 docs/graph-assets.md §2.1）：
 *   book   slug 全局唯一，先到先得
 *   其余   (creator, slug)，同名并存
 */
import { query } from "./pool.js";
import type { AssetRecord, AssetType } from "./asset-registry.js";

/** 内置资产的创作者标识：谁都不能改它，只能 fork。 */
export const BUILTIN_OWNER = "platform";

export type WritePermission =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly suggestFork: boolean };

interface OwnerRow { id: string; creator_user_id: string | null; type: AssetType; slug: string }

/**
 * 能不能改这份资产。
 *
 * 三种结果：
 *   自己的        → 可以改（产生新版本）
 *   内置的        → 不能改，建议 fork
 *   别人的        → 不能改，建议 fork
 * 资产不存在时放行——那是「新建」，由唯一性约束去管。
 */
export async function canWrite(input: {
  readonly type: AssetType;
  readonly slug: string;
  readonly userId?: string;
}): Promise<WritePermission> {
  /**
   * **优先找当前用户自己那份**。
   *
   * 同一个 slug 可以有多份（多样性资产按 (creator, slug) 唯一）：别人的原件、
   * 自己 fork 的副本。若按创建时间取最早那条，用户 fork 完还是改不了自己的东西
   * —— 那条出路就是死的。
   */
  const rows = await query<OwnerRow>(
    `SELECT id, creator_user_id, type, slug FROM asset
      WHERE type = $1 AND slug = $2
      ORDER BY (creator_user_id IS NOT DISTINCT FROM $3) DESC,
               (creator_user_id IS NULL) ASC, created_at ASC
      LIMIT 1`,
    [input.type, input.slug, input.userId ?? null],
  );
  const existing = rows[0];
  if (!existing) return { allowed: true };            // 新建，交给唯一性约束

  const owner = existing.creator_user_id;
  if (owner === BUILTIN_OWNER) {
    return { allowed: false, reason: "内置资产不可修改，请复制一份到自己名下再改。", suggestFork: true };
  }
  if (!input.userId) {
    return { allowed: false, reason: "需要登录才能修改资产。", suggestFork: false };
  }
  if (owner && owner !== input.userId) {
    return { allowed: false, reason: "这是其他创作者的资产，不能直接修改；复制一份到自己名下即可自由编辑。", suggestFork: true };
  }
  return { allowed: true };
}

/**
 * 唯一性资产（book）能不能上传。
 *
 * 《无限恐怖》就那一本书：两份拆解是重复劳动，还会把图谱分裂成两张互不相干的图。
 * 后来者不是没事可做——可以使用它、提交勘误，但不能再传一份。
 */
export async function canPublishBook(slug: string, userId?: string): Promise<WritePermission> {
  const rows = await query<OwnerRow & { title: string }>(
    `SELECT id, creator_user_id, type, slug, title FROM asset
      WHERE type = 'book' AND slug = $1 LIMIT 1`,
    [slug],
  );
  const existing = rows[0];
  if (!existing) return { allowed: true };
  if (existing.creator_user_id && userId && existing.creator_user_id === userId) {
    return { allowed: true };                          // 自己传的，允许更新
  }
  return {
    allowed: false,
    reason: `《${existing.title}》已被其他创作者拆解并上传（先到先得）。你可以直接使用它，或提交勘误补充。`,
    suggestFork: false,                                // 书不 fork —— 会分裂图谱
  };
}

export interface ForkResult {
  readonly asset: AssetRecord | null;
  readonly error?: string;
}

/**
 * fork 一份资产到自己名下。
 *
 * 只对多样性资产有意义：写世界观的 Skill 可以有很多角度，各自演进。
 * book 不给 fork——同一本书拆两遍只会分裂图谱，要改就提勘误。
 */
export async function forkAsset(input: {
  readonly type: AssetType;
  readonly slug: string;
  readonly userId: string;
  readonly userName?: string;
  /** 新 slug；默认沿用原 slug（唯一键含 creator，不会撞）。 */
  readonly newSlug?: string;
}): Promise<ForkResult> {
  if (input.type === "book") {
    return { asset: null, error: "书不支持复制——同一本书拆两遍会分裂图谱。可以直接使用它或提交勘误。" };
  }
  const src = await query<AssetRecord & { id: string; title: string; summary: string; tags: string[]; graph_id: string | null }>(
    `SELECT * FROM asset WHERE type = $1 AND slug = $2
      ORDER BY (creator_user_id IS NULL) ASC, created_at ASC LIMIT 1`,
    [input.type, input.slug],
  );
  const origin = src[0] as unknown as {
    id: string; title: string; summary: string; tags: string[]; graph_id: string | null;
  } | undefined;
  if (!origin) return { asset: null, error: "找不到要复制的资产。" };

  const rows = await query<Record<string, unknown>>(
    `INSERT INTO asset (type, slug, title, creator_user_id, creator_name,
                        visibility, summary, tags, graph_id, forked_from)
     VALUES ($1,$2,$3,$4,$5,'private',$6,$7,$8,$9)
     ON CONFLICT (type, slug, creator_user_id) DO UPDATE SET
       forked_from = EXCLUDED.forked_from
     RETURNING *`,
    [
      input.type, input.newSlug ?? input.slug, origin.title,
      input.userId, input.userName ?? null,
      origin.summary, origin.tags ?? [], origin.graph_id, origin.id,
    ],
  );
  const created = rows[0];
  if (!created) return { asset: null, error: "复制失败。" };

  // 谱系计数：原资产被 fork 了多少次，是它受欢迎程度的信号。
  await query(`UPDATE asset SET fork_count = fork_count + 1 WHERE id = $1`, [origin.id]);

  // 转成对外的驼峰形状——直接抛原始行会让调用方拿到一堆 undefined
  // （creatorUserId 是 undefined 而实际字段叫 creator_user_id）。
  return {
    asset: {
      id: String(created.id),
      type: created.type as AssetType,
      slug: String(created.slug),
      title: String(created.title),
      author: (created.author as string | null) ?? null,
      creatorUserId: (created.creator_user_id as string | null) ?? null,
      creatorName: (created.creator_name as string | null) ?? null,
      visibility: created.visibility as AssetRecord["visibility"],
      reviewStatus: created.review_status as AssetRecord["reviewStatus"],
      graphId: (created.graph_id as string | null) ?? null,
      blobKey: (created.blob_key as string | null) ?? null,
      summary: String(created.summary ?? ""),
      tags: (created.tags as string[]) ?? [],
      version: Number(created.version ?? 1),
      agentCount: Number(created.agent_count ?? 0),
      coverKey: String(created.cover_key ?? ""),
      createdAt: created.created_at instanceof Date
        ? created.created_at.toISOString()
        : String(created.created_at),
    },
  };
}

/**
 * 记一个版本快照。
 *
 * 作者改动已发布资产时调用：旧版本保留，引用方记的 (asset_id, version) 仍能复现。
 * 没有这一步，作者一改就会破坏所有已有引用。
 */
export async function snapshotVersion(input: {
  readonly assetId: string;
  readonly version: number;
  readonly content: unknown;
  readonly changelog?: string;
  readonly userId?: string;
}): Promise<void> {
  await query(
    `INSERT INTO asset_version (asset_id, version, content, changelog, created_by)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (asset_id, version) DO NOTHING`,
    [
      input.assetId, input.version, JSON.stringify(input.content ?? {}),
      input.changelog ?? "", input.userId ?? null,
    ],
  );
}

export interface VersionRecord {
  readonly version: number;
  readonly changelog: string;
  readonly createdBy: string | null;
  readonly createdAt: string;
}

export async function listVersions(assetId: string): Promise<ReadonlyArray<VersionRecord>> {
  const rows = await query<{ version: number; changelog: string; created_by: string | null; created_at: Date | string }>(
    `SELECT version, changelog, created_by, created_at FROM asset_version
      WHERE asset_id = $1 ORDER BY version DESC LIMIT 100`,
    [assetId],
  );
  return rows.map((r) => ({
    version: r.version, changelog: r.changelog, createdBy: r.created_by,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  }));
}

/** 取某个历史版本的内容（复现用）。 */
export async function getVersionContent(assetId: string, version: number): Promise<unknown | null> {
  const rows = await query<{ content: unknown }>(
    `SELECT content FROM asset_version WHERE asset_id = $1 AND version = $2 LIMIT 1`,
    [assetId, version],
  );
  return rows[0]?.content ?? null;
}

/**
 * 提交勘误 —— 唯一性资产的协作通道。
 *
 * 热门书的质量不该锁死在第一个上传者的水平上：后来者发现错漏可以提，
 * 作者或运营审核后并入，贡献者记一份（可分成）。
 */
export async function submitContribution(input: {
  readonly assetId: string;
  readonly contributor: string;
  readonly kind: "correction" | "addition" | "translation";
  readonly payload: unknown;
}): Promise<string | null> {
  const rows = await query<{ id: string }>(
    `INSERT INTO asset_contribution (asset_id, contributor, kind, payload)
     VALUES ($1,$2,$3,$4) RETURNING id`,
    [input.assetId, input.contributor, input.kind, JSON.stringify(input.payload ?? {})],
  );
  return rows[0]?.id ? String(rows[0].id) : null;
}
