/**
 * 能力订阅 —— 「谁在用哪个技能/模板/智能体」。
 *
 * ── 为什么需要订阅这一层 ──
 *
 * 技能既是平台的（59 个内置），又是个人的（自己写的、从别人那儿装的）。
 * `owner_user_id` 表达不了这件事——它只能说「谁造的」，而一个技能造出来之后
 * 要能被很多人各自启用/停用。所以拆成两件事：
 *   · asset —— 这个能力是什么（type 区分技能/流派/智能体/…）
 *   · user_asset_subscription —— 谁在用它
 *
 * 订阅表只挂 `asset_id` 一个真外键，不用「type + target_id」那种多态：
 * 类型已经在 asset 上，删资产时订阅自动级联，查「我订阅的全部」一次 join。
 *
 * ── 与 skill-store.ts 的分工 ──
 *
 * skill-store 管的是**天王模板的归档**（拆书产出的 300KB 大件，走对象存储）。
 * 这里管的是**能力目录与订阅关系**。两者都叫 skill，但不是一回事。
 */
import { isDeepStrictEqual } from "node:util";
import { skillCatalogGroup, type SkillCatalogGroup, type SkillClassification, type SkillPresentation } from "@skoob/engine-contracts";
import { skillTaxonomy, writeSkillTaxonomy } from "./skill-taxonomy.js";
import { storedSkillPresentation, SkillPresentationSchema } from "../skills/classification.js";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { getPool, query, queryStrict } from "./pool.js";
import { createCapabilitySnapshot } from "./capability-snapshot.js";
import { getS3, bucketName, isSourceStoreEnabled } from "./source-store.js";
import type { AssetType } from "./asset-registry.js";
import { GeneralAgentError } from "./general-agent-events.js";

/** 能力的一份文件。技能至少有 SKILL.md，可能还带 references/*。 */
export interface CapabilityFile {
  readonly path: string;
  readonly content: string;
}

export interface CapabilityRecord extends SkillClassification {
  readonly presentation?: SkillPresentation;
  readonly assetId: string;
  readonly type: AssetType;
  /** asset.slug —— 对技能来说就是 skill id。 */
  readonly id: string;
  readonly title: string;
  readonly catalogGroup?: SkillCatalogGroup;
  readonly summary: string;
  readonly creatorUserId: string | null;
  readonly visibility: string;
  readonly updatedAt: string;
  /** 只在按订阅查询时有值。 */
  readonly source?: string;
  readonly enabled?: boolean;
}

interface RawCapability {
  id: string; type: AssetType; slug: string; title: string; summary: string;
  creator_user_id: string | null; visibility: string; updated_at: string;
  source?: string; enabled?: boolean; catalog_group?: SkillCatalogGroup;
  creation_domains?: import("@skoob/engine-contracts").SkillCreationDomain[]; application_scenes?: import("@skoob/engine-contracts").SkillApplicationScene[]; output_modalities?: import("@skoob/engine-contracts").SkillOutputModality[]; presentation?: SkillPresentation;
}

function toRecord(r: RawCapability): CapabilityRecord {
  return {
    assetId: String(r.id), type: r.type, id: r.slug, title: r.title, ...(r.type === "skill" ? skillTaxonomy(r) : {}),
    catalogGroup: r.type === "skill" ? skillCatalogGroup({ id: r.slug, catalogGroup: r.catalog_group, source: r.source }) : undefined, summary: r.summary, creatorUserId: r.creator_user_id,
    visibility: r.visibility, updatedAt: r.updated_at,
    ...(r.source !== undefined ? { source: r.source } : {}),
    ...(r.enabled !== undefined ? { enabled: r.enabled } : {}),
  };
}

const COLS = `a.creation_domains,a.application_scenes,a.output_modalities,a.presentation,a.catalog_group, a.id, a.type, a.slug, a.title, a.summary, a.creator_user_id, a.visibility,
  to_char(a.updated_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS updated_at`;

/**
 * 登记一个能力（幂等）。
 *
 * @returns 资产 id；未配置数据库返回 null。数据库写入失败抛错并完整回滚。
 */
export interface CapabilityUpsertInput {
  readonly type: AssetType;
  readonly id: string;
  readonly title: string;
  readonly catalogGroup?: SkillCatalogGroup;
  readonly creationDomains?: SkillClassification["creationDomains"];
  readonly applicationScenes?: SkillClassification["applicationScenes"];
  readonly outputModalities?: SkillClassification["outputModalities"];
  readonly presentation?: SkillPresentation;
  readonly summary?: string;
  readonly source?: string;
  readonly subtype?: string;
  readonly creatorUserId?: string | null;
  readonly visibility?: "private" | "unlisted" | "public";
  readonly files?: ReadonlyArray<CapabilityFile>;
}

function sameCapability(input: CapabilityUpsertInput, asset: Record<string, any>, files: readonly CapabilityFile[]): boolean {
  const byPath = (entries: readonly CapabilityFile[]) => [...entries].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const sameLabels = (left: readonly string[] | undefined, right: readonly string[] | undefined) => isDeepStrictEqual([...(left ?? [])].sort(), [...(right ?? [])].sort());
  return asset.title === input.title && asset.summary === (input.summary ?? "")
    && (input.visibility === undefined || asset.visibility === input.visibility)
    && (input.source === undefined || asset.source === input.source)
    && (input.subtype === undefined || asset.subtype === input.subtype)
    && (input.catalogGroup === undefined || asset.catalog_group === input.catalogGroup)
    && (input.creationDomains === undefined || sameLabels(asset.creation_domains, input.creationDomains))
    && (input.applicationScenes === undefined || sameLabels(asset.application_scenes, input.applicationScenes))
    && (input.outputModalities === undefined || sameLabels(asset.output_modalities, input.outputModalities))
    && (input.presentation === undefined || isDeepStrictEqual(asset.presentation, storedSkillPresentation(SkillPresentationSchema.parse(input.presentation))))
    && (input.files === undefined || isDeepStrictEqual(byPath(files), byPath(input.files)));
}

/** Normal edits retain their new-version contract; only startup sync skips unchanged content. */
async function writeCapability(input: CapabilityUpsertInput, skipUnchanged = false): Promise<{ assetId: string | null; changed: boolean }> {
  /*
   * 冲突目标要按「有没有创建者」分开写。
   *
   * asset 上的 `UNIQUE (type, slug, creator_user_id)` 对 creator_user_id IS NULL
   * 的行**不生效**——SQL 里 NULL ≠ NULL。平台内置资产全是 NULL，于是那条
   * ON CONFLICT 永远命中不了，每写一次就多一份（实测：种子脚本跑第二遍，
   * 59 个技能变成 118 个）。迁移 033 为这批行补了部分唯一索引，这里对上它。
   */
  const conflictTarget = input.creatorUserId
    ? "(type, slug, creator_user_id)"
    : "(type, slug) WHERE creator_user_id IS NULL";
  const pool = getPool(); if (!pool) return { assetId: null, changed: false };
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const inserted = await db.query(`INSERT INTO asset(type,slug,title,summary,creator_user_id,visibility,review_status,catalog_group,source,subtype)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT ${conflictTarget} DO NOTHING RETURNING id,version,type,slug,title,summary,source,subtype,catalog_group,creation_domains,application_scenes,output_modalities,presentation,cover_key`,
    [input.type, input.id, input.title, input.summary ?? "", input.creatorUserId ?? null, input.visibility ?? "public", input.creatorUserId ? "pending" : "approved", input.type === "skill" ? skillCatalogGroup({ id: input.id, catalogGroup: input.catalogGroup }) : "", input.source ?? "user", input.subtype ?? ""]);
    let asset = inserted.rows[0];
    let files: readonly CapabilityFile[] = [];
    if (!asset) {
      asset = (await db.query(`SELECT id,version,type,slug,title,summary,source,subtype,catalog_group,creation_domains,application_scenes,output_modalities,presentation,cover_key,visibility FROM asset
        WHERE type=$1 AND slug=$2 AND creator_user_id IS NOT DISTINCT FROM $3::text FOR UPDATE`, [input.type, input.id, input.creatorUserId ?? null])).rows[0];
      if (!asset) throw new GeneralAgentError("CAPABILITY_CONFLICT", "能力记录已变化，请刷新后重试", 409);
      files = (await db.query("SELECT path,content FROM asset_content WHERE asset_id=$1 ORDER BY path", [asset.id])).rows;
      if (skipUnchanged && sameCapability(input, asset, files)) {
        await db.query("COMMIT");
        return { assetId: String(asset.id), changed: false };
      }
      const { visibility: _visibility, ...previousSnapshotAsset } = asset;
      await db.query("INSERT INTO asset_version(asset_id,version,content,created_by) VALUES($1,$2,$3,$4) ON CONFLICT(asset_id,version) DO NOTHING",
        [asset.id, asset.version, createCapabilitySnapshot({ ...previousSnapshotAsset, id: String(asset.id) }, files), input.creatorUserId ?? null]);
      asset = (await db.query(`UPDATE asset SET title=$2,summary=$3,visibility=$4,version=version+1,updated_at=now(),source=COALESCE($5,source),subtype=COALESCE($6,subtype)
        WHERE id=$1 RETURNING id,version,type,slug,title,summary,source,subtype,catalog_group,creation_domains,application_scenes,output_modalities,presentation,cover_key`, [asset.id, input.title, input.summary ?? "", input.visibility ?? "public", input.source ?? null, input.subtype ?? null])).rows[0];
    }
    if (input.type === "skill") await db.query("UPDATE asset SET catalog_group=$2 WHERE id=$1 AND ($3 OR catalog_group='')", [asset.id, skillCatalogGroup({ id: input.id, catalogGroup: input.catalogGroup }), input.catalogGroup !== undefined]);
    if (input.type === "skill") await writeSkillTaxonomy(db, asset.id, input);
    // The new version snapshot captures exactly the metadata written in this transaction.
    asset = { ...asset,
      ...(input.catalogGroup !== undefined ? { catalog_group: input.catalogGroup } : {}),
      ...(input.creationDomains !== undefined ? { creation_domains: [...input.creationDomains] } : {}),
      ...(input.applicationScenes !== undefined ? { application_scenes: [...input.applicationScenes] } : {}),
      ...(input.outputModalities !== undefined ? { output_modalities: [...input.outputModalities] } : {}),
      ...(input.presentation !== undefined ? { presentation: storedSkillPresentation(SkillPresentationSchema.parse(input.presentation)) } : {}),
    };
    if (input.files) {
      files = input.files;
      await db.query("DELETE FROM asset_content WHERE asset_id=$1", [asset.id]);
      for (const file of files) await db.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,$2,$3)", [asset.id, file.path, file.content]);
    }
    await db.query("INSERT INTO asset_version(asset_id,version,content,created_by) VALUES($1,$2,$3,$4)",
      [asset.id, asset.version, createCapabilitySnapshot({ ...asset, id: String(asset.id) }, files), input.creatorUserId ?? null]);
    await db.query("COMMIT");
    return { assetId: String(asset.id), changed: true };
  } catch (error) { await db.query("ROLLBACK"); throw error; }
  finally { db.release(); }
}

/** User edits / explicit saves always produce a version, preserving the existing contract. */
export async function upsertCapability(input: CapabilityUpsertInput): Promise<string | null> {
  return (await writeCapability(input)).assetId;
}

/** Platform startup compares the locked row and actual bytes, without new locks or subscriptions. */
export async function syncBuiltinCapability(input: Omit<CapabilityUpsertInput, "type" | "source" | "subtype" | "creatorUserId" | "visibility"> & { readonly files: readonly CapabilityFile[] }) {
  return writeCapability({ ...input, type: "skill", source: "builtin", subtype: "builtin", creatorUserId: null, visibility: "public" }, true);
}

/**
 * 读某个能力的一份文件。
 *
 * 天王模板的本体（`novel-skill.json`，300KB）就靠它取——原来散在四五处
 * `readFile(join(root, ".skoob", "skills", id, "novel-skill.json"))`，
 * 每处各写一遍 try/catch，改存储要改四遍。
 */
export async function readCapabilityFile(
  slug: string,
  path: string,
): Promise<string | null> {
  // 全库禁 JOIN（用户裁决 2026-09-09）：先按 slug 定位资产 id，再单表查内容。
  const assetRows = await query<{ id: string }>(
    `SELECT id FROM asset WHERE type = 'skill' AND slug = $1 LIMIT 1`,
    [slug],
  );
  if (assetRows.length === 0) return null;
  const rows = await query<{ content: string }>(
    `SELECT content FROM asset_content WHERE asset_id = $1 AND path = $2 LIMIT 1`,
    [assetRows[0]!.id, path],
  );
  return rows[0]?.content ?? null;
}

/** 这个能力的全部文件。 */
/**
 * 按 slug 读一个技能的全部文件。
 *
 * 归档、分发这类「整包」的活儿要的是全部文件，而调用方手上通常只有 slug
 * （技能 id），没有 assetId——先查一次 id 再查内容是两次往返，
 * 而中间那一步一旦漏了 `type = 'skill'`，同名的流派资产就会被当成技能拿走。
 */
export async function readCapabilityFilesBySlug(slug: string): Promise<ReadonlyArray<CapabilityFile>> {
  // 全库禁 JOIN：两步单表（先定位资产 id，再查全部内容文件）。
  const assetRows = await query<{ id: string }>(
    `SELECT id FROM asset WHERE type = 'skill' AND slug = $1 LIMIT 1`,
    [slug],
  );
  if (assetRows.length === 0) return [];
  const rows = await query<{ path: string; content: string }>(
    `SELECT path, content FROM asset_content WHERE asset_id = $1 ORDER BY path`,
    [assetRows[0]!.id],
  );
  return rows.map((r) => ({ path: r.path, content: r.content }));
}
export async function readCapabilityFiles(assetId: string): Promise<ReadonlyArray<CapabilityFile>> {
  const rows = await query<{ path: string; content: string }>(
    `SELECT path, content FROM asset_content WHERE asset_id = $1 ORDER BY path`, [assetId],
  );
  return rows.map((r) => ({ path: r.path, content: r.content }));
}

/**
 * 平台上看得到的能力（能力市场用）。
 *
 * 看得到 = 公开且过审的 + **自己造的**（含未过审）。少了后半句，用户写完
 * 自己的技能就再也找不到它了。
 */
export async function listCapabilities(opts: {
  readonly type: AssetType;
  readonly userId?: string | null;
  readonly limit?: number;
}): Promise<ReadonlyArray<CapabilityRecord>> {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
  const rows = await query<RawCapability>(
    `SELECT ${COLS} FROM asset a
      WHERE a.type = $1
        AND (
          (a.visibility = 'public' AND a.review_status = 'approved')
          OR ($2::text IS NOT NULL AND a.creator_user_id = $2)
        )
      ORDER BY a.title
      LIMIT ${limit}`,
    [opts.type, opts.userId ?? null],
  );
  return rows.map(toRecord);
}

/** 这个人订阅了哪些能力（默认只列启用的）。 */
export async function listSubscribed(opts: {
  readonly userId: string;
  readonly type?: AssetType;
  readonly includeDisabled?: boolean;
}): Promise<ReadonlyArray<CapabilityRecord>> {
  if (!opts.userId) return [];
  // 全库禁 JOIN（用户裁决 2026-09-09）：订阅与资产各查各表，按 ID 在内存拼装。
  const subs = await query<{ asset_id: string; source: string; enabled: boolean }>(
    `SELECT asset_id, source, enabled FROM user_asset_subscription
      WHERE user_id = $1${opts.includeDisabled ? "" : " AND enabled"}`,
    [opts.userId],
  );
  if (subs.length === 0) return [];
  const assetIds = subs.map((sub) => sub.asset_id);
  const assetById = new Map(
    (await query<RawCapability>(
      `SELECT ${COLS} FROM asset a
        WHERE a.id = ANY($1::bigint[])
          AND ($2::text IS NULL OR a.type = $2)
          AND (a.type <> 'skill' OR a.creator_user_id=$3 OR (a.visibility IN ('public','unlisted') AND a.review_status='approved'))
        ORDER BY a.type, a.title`,
      [assetIds, opts.type ?? null, opts.userId],
    )).map((row) => [String(row.id), row]),
  );
  const rows: RawCapability[] = [];
  for (const sub of subs) {
    const asset = assetById.get(sub.asset_id);
    if (!asset) continue;
    rows.push({ ...asset, source: sub.source, enabled: sub.enabled });
  }
  return rows.map(toRecord);
}

/** 订阅 / 改启用状态。`enabled=false` 是「留着先不用」，删行才是「不要了」。 */
export async function subscribeCapability(input: {
  readonly userId: string;
  readonly assetId: string;
  readonly source?: "builtin" | "user" | "purchased";
  readonly enabled?: boolean;
}): Promise<void> {
  const saved = await queryStrict<{ asset_id: string }>(
    `INSERT INTO user_asset_subscription (user_id, asset_id, source, enabled)
     SELECT $1, a.id, $3, $4 FROM asset a WHERE a.id=$2
       AND (a.type <> 'skill' OR a.creator_user_id=$1 OR (a.visibility IN ('public','unlisted') AND a.review_status='approved'))
     ON CONFLICT (user_id, asset_id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       -- source 不覆盖：平台默认给的那份，用户手动开关之后仍然是平台给的。
       subscribed_at = user_asset_subscription.subscribed_at
     RETURNING asset_id`,
    [input.userId, input.assetId, input.source ?? "user", input.enabled ?? true],
  );
  if (!saved.length) throw new GeneralAgentError("CAPABILITY_FORBIDDEN", "技能不存在、未公开过审或不属于你，不能订阅", 403);
}

/**
 * 删掉一个能力本体。
 *
 * 只该用在**自己造的**东西上：平台内置的不属于任何人，个人「删除」的语义是
 * 退订，不是把它从平台上抹掉——那会连带删掉所有人的订阅（外键级联）。
 * 调用方必须先确认 creator_user_id 是自己。
 */
/**
 * 把一个能力的内容打包落进对象存储，返回它的键。
 *
 * ── 什么时候调 ──
 *
 * **发布时**，不是每次保存。草稿会改很多遍，每存一次就传一次纯属浪费；
 * 而且草稿只有作者要读，库里那份就够了。发布意味着「这一版要给别人用」，
 * 那时才值得落一份到文件服务器——它是分发用的副本，也是库出问题时还能取回
 * 内容的那一份。
 *
 * @returns 对象键；没配对象存储、没有内容、或写失败都返回 undefined。
 *   **失败不抛**：内容在库里是完整的，副本可以补，不该因此拦住发布。
 */
export async function archiveCapabilityContent(assetId: string): Promise<string | undefined> {
  if (!isSourceStoreEnabled()) return undefined;
  const files = await readCapabilityFiles(assetId);
  if (files.length === 0) return undefined;

  const s3 = getS3();
  if (!s3) return undefined;
  // 一个能力可能有多份文件（SKILL.md + references/*），打包成一份 JSON——
  // 分发要的是整包，拆成多个对象只会多出一套一致性问题。
  const key = `capabilities/${assetId}/v${Date.now()}.json`;
  try {
    await s3.send(new PutObjectCommand({
      Bucket: bucketName(),
      Key: key,
      Body: JSON.stringify(files),
      ContentType: "application/json",
    }));
    return key;
  } catch (error) {
    console.warn(`[capability] ${assetId} 落对象存储失败：${String(error)}`);
    return undefined;
  }
}

/**
 * 发布一个能力：私有草稿 → 公开候选。
 *
 * ── 草稿与发布的分界 ──
 *
 * `visibility='private'` 是草稿：只有作者看得见，内容只在库里（asset_content）。
 * 发布之后要过审才真正公开（review_status），所以这一步只是把它推上待审队列，
 * 不是直接对所有人可见——版权是这门生意的红线。
 *
 * ── 为什么发布时才写对象存储 ──
 *
 * 草稿会改很多遍，每存一次就传一次对象存储纯属浪费；而且草稿只有作者要读，
 * 库里那份就够了。发布意味着「这一版要给别人用」，那时才值得落一份到文件
 * 服务器上——它是分发用的副本，也是库挂了之后还能取回内容的那一份。
 *
 * @param blobKey 内容在对象存储里的键。传空表示这次不落文件（没配对象存储时）。
 */
export async function publishCapability(input: {
  readonly assetId: string;
  /** 只有作者能发布自己的东西。 */
  readonly userId: string;
  readonly blobKey?: string;
}): Promise<boolean> {
  const rows = await queryStrict<{ id: string }>(
    `UPDATE asset
        SET visibility = 'public',
            -- 公开要过审：发布只是推上待审队列，不是直接对所有人可见。
            review_status = 'pending',
            blob_key = COALESCE($3, blob_key),
            updated_at = now()
      WHERE id = $1 AND creator_user_id = $2
      RETURNING id`,
    [input.assetId, input.userId, input.blobKey ?? null],
  );
  // 改不到行 = 不是你的东西，或者根本没这个资产。
  return rows.length > 0;
}

/** 撤回发布：公开候选 → 私有草稿。审核中或已过审都能撤。 */
export async function unpublishCapability(assetId: string, userId: string): Promise<boolean> {
  const rows = await queryStrict<{ id: string }>(
    `UPDATE asset SET visibility = 'private', review_status = 'pending', updated_at = now()
      WHERE id = $1 AND creator_user_id = $2 RETURNING id`,
    [assetId, userId],
  );
  return rows.length > 0;
}

export async function deleteCapability(assetId: string): Promise<void> {
  // 全库禁用外键（049）：子表按 ID 显式删，不再依赖级联。
  await queryStrict(`DELETE FROM asset_content WHERE asset_id = $1`, [assetId]);
  await queryStrict(`DELETE FROM asset_contribution WHERE asset_id = $1`, [assetId]);
  await queryStrict(`DELETE FROM asset_usage WHERE asset_id = $1`, [assetId]);
  await queryStrict(`DELETE FROM asset_version WHERE asset_id = $1`, [assetId]);
  await queryStrict(`DELETE FROM user_asset_subscription WHERE asset_id = $1`, [assetId]);
  await queryStrict(`DELETE FROM asset WHERE id = $1`, [assetId]);
}

export async function unsubscribeCapability(userId: string, assetId: string): Promise<void> {
  await queryStrict(
    `DELETE FROM user_asset_subscription WHERE user_id = $1 AND asset_id = $2`,
    [userId, assetId],
  );
}

/**
 * 把平台内置的能力默认订阅给某个人。
 *
 * 新用户进来该有一套能用的技能，而不是空列表——「什么都没有」和「有但没开」
 * 对新人是同一种劝退。
 */
export async function subscribeBuiltins(userId: string, type: AssetType): Promise<number> {
  if (!userId) return 0;
  const rows = await query<{ asset_id: string }>(
    `INSERT INTO user_asset_subscription (user_id, asset_id, source)
     SELECT $1, a.id, 'builtin' FROM asset a
      WHERE a.type = $2 AND a.creator_user_id IS NULL
        AND a.type NOT IN ('agent','setting') AND a.catalog_group<>'strategist'
        AND a.visibility = 'public' AND a.review_status = 'approved'
     ON CONFLICT (user_id, asset_id) DO NOTHING
     RETURNING asset_id`,
    [userId, type],
  );
  return rows.length;
}

/* ── 安装计数与按 slug 定位（技能市场：计数展示 / 安装卸载） ── */

/**
 * 按 (type, slug) 找能力——不管谁创建的、什么可见性。
 *
 * 安装/卸载/isMine 都只认 slug（对技能来说 slug 就是 skill id）：市场里的
 * 一条技能可能对应多份资产（别人的原件、我 fork 的副本），这里取**最早那份
 * 原件**作为「市场条目」——fork 的副本不该在市场上另开一行。
 */
export async function findCapabilityBySlug(
  type: AssetType,
  slug: string,
): Promise<CapabilityRecord | null> {
  const rows = await query<RawCapability>(
    `SELECT ${COLS} FROM asset a
      WHERE a.type = $1 AND a.slug = $2
      ORDER BY (a.creator_user_id IS NULL) DESC, a.created_at ASC
      LIMIT 1`,
    [type, slug],
  );
  return rows[0] ? toRecord(rows[0]) : null;
}

/**
 * 安装人数（按 slug 汇总，按用户去重）。
 *
 * 「被多少人下载」的口径（用户裁决 2026-09-09）：同一人反复装卸只算 1，
 * 卸载也不减——订阅行删了计数还在，所以这里不能用 `COUNT(*)` 现算现卖，
 * 得有一个只增不减的事件痕迹。实现：订阅表留着「当前装着的人」，累计人数
 * 另用 `asset_usage`（install 事件每人只记一次，ON CONFLICT 吃掉重装）。
 * 传空列表直接返回空 Map，不打库。
 */
/** Asset IDs are already authorized by the caller; count the usage table without a JOIN. */
export async function installCountsByAssetIds(assetIds: readonly string[]): Promise<Map<string, number>> {
  if (!assetIds.length) return new Map();
  const rows = await query<{ asset_id: string; n: string }>(`SELECT asset_id::text,COUNT(DISTINCT user_id)::text AS n FROM asset_usage WHERE asset_id=ANY($1::bigint[]) AND context='install' GROUP BY asset_id`, [assetIds]);
  return new Map(rows.map(row => [row.asset_id, Number(row.n)]));
}

export async function installCountsBySlug(
  type: AssetType,
  slugs: ReadonlyArray<string>,
): Promise<Map<string, number>> {
  if (slugs.length === 0) return new Map();
  const rows = await query<{ slug: string; n: string | number }>(
    `SELECT a.slug, COUNT(DISTINCT u.user_id)::text AS n
      FROM asset_usage u
      JOIN asset a ON a.id = u.asset_id
      WHERE a.type = $1 AND a.slug = ANY($2) AND u.context = 'install'
      GROUP BY a.slug`,
    [type, slugs],
  );
  return new Map(rows.map((r) => [r.slug, Number(r.n)]));
}

/** 记一次安装事件（每人每资产只记一次——重装不重复计数）。 */
export async function recordInstallOnce(userId: string, assetId: string): Promise<void> {
  await queryStrict(
    `INSERT INTO asset_usage (asset_id, user_id, context)
      SELECT $1, $2, 'install'
      WHERE NOT EXISTS (
        SELECT 1 FROM asset_usage WHERE asset_id = $1 AND user_id = $2 AND context = 'install'
      )`,
    [assetId, userId],
  );
}
