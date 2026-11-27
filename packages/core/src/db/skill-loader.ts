import { readAgentSkillAssetIds, SkillAssetIdsSchema, skillCatalogGroup } from "@skoob/engine-contracts";
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { SkillPackageSchema, parseSkillDeclaration, validateSkillPackage, validateStoredSkillPackage, type SkillPackageValidation } from "../skills/skill-package.js";
import { GeneralAgentError, type GeneralRunLease } from "./general-agent-store.js";
import { readVerifiedSkillTrial } from "./general-skill-evidence.js";
import { readCapabilitySnapshot } from "./capability-snapshot.js";
import { subscribeCapability, subscribeBuiltins, recordInstallOnce, installCountsByAssetIds } from "./capability-store.js";
import { skillPresentationView, skillTaxonomy, writeSkillTaxonomy, type SkillDirectoryFilter } from "./skill-taxonomy.js";

const Id = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(value => /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n);
const Version = z.number().int().positive();
const AgentUid = z.string().min(1).max(256);
const Save = SkillPackageSchema.extend({ assetId: Id.optional(), expectedVersion: Version.optional(), changelog: z.string().max(2000).default(""), trialId: z.string().regex(/^trial-[a-f0-9]{48}$/).optional(), agentUid: AgentUid.optional() })
  .refine(value => Boolean(value.assetId) === (value.expectedVersion !== undefined), "更新技能需要assetId和expectedVersion");
const Restore = z.object({ assetId: Id, expectedVersion: Version, restoreVersion: Version, changelog: z.string().max(2000).optional() }).strict();
type Package = SkillPackageValidation & { manifest: NonNullable<SkillPackageValidation["manifest"]>; assetMetadata?: Record<string, any>; assetMetadataFromVersion?: boolean };
type Receipt = { assetId: string; version: number; packageHash: string };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const missing = () => new GeneralAgentError("SKILL_NOT_FOUND", "技能不存在或不可访问", 404);
function checked(files: unknown, legacyManifest?: NonNullable<SkillPackageValidation["legacyManifest"]>): Package {
  const validation = legacyManifest ? validateStoredSkillPackage({ files }, legacyManifest) : validateSkillPackage({ files });
  if (!validation.valid || !validation.manifest) throw new GeneralAgentError("INVALID_SKILL_PACKAGE", validation.issues.map(issue => `${issue.path}: ${issue.message}`).join("；"), 400);
  return validation as Package;
}
const snapshot = (pack: Package, assetMetadata = pack.assetMetadata) => ({ format: "skoob-skill-package-v1", packageHash: pack.packageHash, files: pack.files,
  ...(assetMetadata ? { asset: assetMetadata } : {}),
  ...(pack.legacyManifest ? { legacyManifest: pack.legacyManifest } : {}) });
const legacyManifest = (asset: { id: string; slug: string; title: string; summary: string }) => ({
  id: /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(asset.slug) && asset.slug.length <= 64 ? asset.slug : `asset-${asset.id}`,
  name: asset.title || asset.slug, description: asset.summary || asset.title || asset.slug,
});

/** Explicit immutable metadata wins; legacy snapshots without it fall back to
 * their own declaration before today's business metadata. */
function selectedMetadata(current: Record<string, any>, historical: Record<string, any> | undefined, declaration?: Partial<NonNullable<Package["manifest"]>>) {
  return { ...current, ...historical,
    creation_domains: historical?.creation_domains !== undefined ? historical.creation_domains : declaration?.creationDomains ?? current.creation_domains,
    application_scenes: historical?.application_scenes !== undefined ? historical.application_scenes : declaration?.applicationScenes ?? current.application_scenes,
    output_modalities: historical?.output_modalities !== undefined ? historical.output_modalities : declaration?.outputModalities ?? current.output_modalities,
    presentation: historical?.presentation !== undefined ? historical.presentation : declaration?.presentation ?? current.presentation,
    // The existing cover store is a mutable current illustration, separate from method versions.
    cover_key: current.cover_key,
  };
}

/** Private version writes share one transaction with their deduplication
 * receipt. No slug-first lookup and no process-local cache participates. */
export class SkillLoader {
  constructor(readonly pool: Pool) {}
  private async transaction<T>(action: (db: PoolClient) => Promise<T>, readOnly = false) {
    const db = await this.pool.connect();
    try {
      await db.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
      const result = await action(db); await db.query("COMMIT"); return result;
    } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
  }
  private async lease(db: PoolClient, lease: GeneralRunLease) {
    const active = await db.query(`SELECT slug AS id FROM agent_run WHERE slug=$1 AND owner_id=$2 AND session_id=$3
      AND lease_owner=$4 AND lease_epoch=$5 AND lease_until>clock_timestamp() AND status='running' AND NOT cancel_requested FOR UPDATE`,
    [lease.id, lease.ownerId, lease.sessionId, lease.worker, lease.epoch]);
    if (!active.rowCount) throw new GeneralAgentError("LEASE_LOST", "任务执行权已变更，未保存技能");
  }
  private async asset(db: PoolClient, ownerId: string, id: string, mode: "load" | "write" | "selection" | "catalog" | "read") {
    if (!Id.safeParse(id).success) throw missing();
    const row = (await db.query(`SELECT id,slug,title,summary,creator_user_id,visibility,review_status,lifecycle,version,source,subtype,catalog_group,creation_domains,application_scenes,output_modalities,presentation,cover_key FROM asset WHERE id=$1 AND type='skill'${mode === "write" || mode === "selection" ? " FOR UPDATE" : ""}`, [id])).rows[0];
    if (!row) throw missing();
    if (mode === "write") {
      if (row.creator_user_id !== ownerId) throw missing();
      if (row.visibility !== "private") throw new GeneralAgentError("SKILL_NOT_PRIVATE", "此接口只修改私有技能；已发布技能请通过现有草稿流程修改", 409);
    } else {
      if (row.creator_user_id !== ownerId && (row.visibility === "private" || row.review_status !== "approved")) throw missing();
      // Unbinding changes the picker, not the availability of an old public or owned reference.
      if (mode === "read" || skillCatalogGroup({ id: row.slug, catalogGroup: row.catalog_group }) === "strategist") return row;
      const subscription = (await db.query("SELECT enabled FROM user_asset_subscription WHERE user_id=$1 AND asset_id=$2", [ownerId, id])).rows[0];
      const builtin = row.creator_user_id === null && row.source === "builtin" && row.subtype === "builtin"
        && row.visibility === "public" && row.review_status === "approved";
      if (!subscription && (mode === "catalog" || (row.creator_user_id !== ownerId && !builtin))) throw missing();
      if (subscription && !subscription.enabled) throw new GeneralAgentError("SKILL_DISABLED", "技能已停用，请先启用", 409);
    }
    return row;
  }
  private async writableAgent(db: PoolClient, ownerId: string, uid: string, lock = false) {
    AgentUid.parse(uid);
    const denied = () => new GeneralAgentError("NOT_YOUR_AGENT", "智能体不存在或不可编辑", 403);
    const agent = (await db.query(`SELECT id,uid,owner_user_id,origin,profile_extra FROM agent WHERE uid=$1${lock ? " FOR UPDATE" : ""}`, [uid])).rows[0];
    if (!agent) {
      const avatar = (await db.query(`SELECT id,uid,owner_user_id,profile_extra FROM user_assistant WHERE uid=$1${lock ? " FOR UPDATE" : ""}`, [uid])).rows[0];
      if (!avatar || avatar.owner_user_id !== ownerId) throw denied();
      return { ...avatar, table: "user_assistant" as const };
    }
    if (!agent.origin.startsWith("book:")) {
      if (agent.owner_user_id !== ownerId) throw denied();
      return { ...agent, table: "agent" as const };
    }
    const originId = agent.origin.slice("book:".length);
    const book = (await db.query("SELECT owner_user_id FROM book WHERE slug=$1", [originId])).rows[0];
    if (book) {
      if (!book.owner_user_id) throw denied();
      if (book.owner_user_id !== ownerId) {
        const member = (await db.query("SELECT role FROM book_member WHERE book_id=$1 AND user_id=$2", [originId, ownerId])).rows[0];
        if (member?.role !== "co_creator") throw denied();
      }
      return { ...agent, table: "agent" as const };
    }
    let source = (await db.query("SELECT owner_user_id FROM tianwang_source WHERE source_id=$1", [originId])).rows[0];
    if (!source) {
      const assets = (await db.query("SELECT slug,creator_user_id FROM asset WHERE type='book' AND (slug=$1 OR graph_id=$1)", [originId])).rows;
      if (assets.length !== 1) throw denied();
      source = (await db.query("SELECT owner_user_id FROM tianwang_source WHERE source_id=$1", [assets[0].slug])).rows[0]
        ?? { owner_user_id: assets[0].creator_user_id };
    }
    if (source.owner_user_id !== ownerId) throw denied();
    return { ...agent, table: "agent" as const };
  }
  async assertAgentWriteable(ownerId: string, uid: string): Promise<void> {
    await this.transaction(async db => { await this.writableAgent(db, ownerId, uid); }, true);
  }
  private async checkedSkillAssetIds(db: PoolClient, ownerId: string, ids: unknown, publicOnly = false) {
    const parsed = SkillAssetIdsSchema.parse(ids);
    for (const id of parsed) {
      const asset = await this.asset(db, ownerId, id, "load");
      if (publicOnly && (asset.visibility !== "public" || asset.review_status !== "approved" || asset.lifecycle !== "ready")) throw missing();
      await this.version(db, asset, asset.version);
    }
    return parsed;
  }
  async validateSkillAssetIds(ownerId: string, ids: unknown, publicOnly = false): Promise<string[]> {
    return this.transaction(db => this.checkedSkillAssetIds(db, ownerId, ids, publicOnly), true);
  }
  async setAgentSkillAssetIds(ownerId: string, uid: string, ids: unknown) {
    return this.transaction(async db => {
      const agent = await this.writableAgent(db, ownerId, uid, true);
      const skillAssetIds = await this.checkedSkillAssetIds(db, ownerId, ids);
      await db.query(`UPDATE ${agent.table} SET profile_extra=jsonb_set(profile_extra,'{skillAssetIds}',$2::jsonb),updated_at=now() WHERE id=$1`, [agent.id, JSON.stringify(skillAssetIds)]);
      return { agentUid: uid, skillAssetIds };
    });
  }
  private async version(db: PoolClient, asset: { id: string; version: number; slug: string; title: string; summary: string }, version: number): Promise<Package> {
    Version.parse(version);
    const stored = (await db.query("SELECT content FROM asset_version WHERE asset_id=$1 AND version=$2", [asset.id, version])).rows[0];
    if (stored) {
      try {
        if (stored.content?.format === "skoob-capability-files-v1") {
          const archived = readCapabilitySnapshot(stored.content, { id: String(asset.id), version, type: "skill" });
          return { ...checked(archived.files, legacyManifest(archived.asset)), assetMetadata: archived.asset, assetMetadataFromVersion: true };
        }
        if (stored.content?.format !== "skoob-skill-package-v1") throw new Error("Unsupported snapshot");
        const pack = checked(stored.content.files, stored.content.legacyManifest);
        if (pack.packageHash !== stored.content.packageHash) throw new Error("Snapshot hash mismatch");
        return { ...pack, ...(stored.content.asset ? { assetMetadata: stored.content.asset, assetMetadataFromVersion: true } : {}) };
      } catch (error) {
        if (error instanceof GeneralAgentError) throw error;
        throw new GeneralAgentError("SKILL_INTEGRITY", "技能版本快照不可校验，未用其他版本替代", 409);
      }
    }
    if (version !== asset.version) throw new GeneralAgentError("SKILL_VERSION_NOT_FOUND", "指定技能版本没有可读取的快照", 404);
    // Legacy current packages have no full snapshot yet. Read them in this same
    // transaction; the first versioned edit preserves these bytes before writing.
    const files = (await db.query("SELECT path,content FROM asset_content WHERE asset_id=$1 ORDER BY path", [asset.id])).rows;
    return { ...checked(files, legacyManifest(asset)), assetMetadata: asset, assetMetadataFromVersion: false };
  }
  async save(lease: GeneralRunLease, callId: string, input: z.input<typeof Save>): Promise<Receipt> {
    const args = Save.parse(input); const pack = checked(args.files);
    return this.mutate(lease, callId, { kind: "save", assetId: args.assetId, expectedVersion: args.expectedVersion, changelog: args.changelog, pack, trialId: args.trialId, agentUid: args.agentUid,
      inputHash: hash({ kind: "save", assetId: args.assetId ?? null, expectedVersion: args.expectedVersion ?? null, changelog: args.changelog, packageHash: pack.packageHash, ...(args.trialId ? { trialId: args.trialId } : {}), ...(args.agentUid ? { agentUid: args.agentUid } : {}) }) });
  }
  async verifiedTrial(ownerId: string, sessionId: string, trialId: string, packageHash?: string) {
    return this.transaction(db => readVerifiedSkillTrial(db, ownerId, sessionId, trialId, packageHash), true);
  }
  async restore(lease: GeneralRunLease, callId: string, input: z.input<typeof Restore>): Promise<Receipt> {
    const args = Restore.parse(input);
    return this.mutate(lease, callId, { ...args, kind: "restore", changelog: args.changelog ?? `恢复版本 ${args.restoreVersion}`, inputHash: hash({ kind: "restore", ...args }) });
  }
  private async mutate(lease: GeneralRunLease, callId: string, input: {
    kind: "save" | "restore"; assetId?: string; expectedVersion?: number; restoreVersion?: number; pack?: Package; changelog: string; inputHash: string; trialId?: string; agentUid?: string;
  }): Promise<Receipt> {
    z.string().min(1).max(256).parse(callId);
    return this.transaction(async db => {
      await this.lease(db, lease);
      const prior = (await db.query("SELECT * FROM agent_skill_operation WHERE run_id=$1 AND step_key=$2", [lease.id, callId])).rows[0];
      if (prior) {
        if (prior.owner_id !== lease.ownerId || prior.session_id !== lease.sessionId || prior.input_hash !== input.inputHash) throw new GeneralAgentError("IDEMPOTENCY_CONFLICT", "同一次技能操作不能更换输入");
        return { assetId: String(prior.asset_id), version: prior.version, packageHash: prior.package_hash };
      }
      const agent = input.agentUid ? await this.writableAgent(db, lease.ownerId, input.agentUid, true) : undefined;
      let asset: { id: string; version: number; slug: string; title: string; summary: string };
      let pack = input.pack;
      const validation = input.trialId ? await readVerifiedSkillTrial(db, lease.ownerId, lease.sessionId, input.trialId, pack?.packageHash, true) : undefined;
      if (input.assetId) {
        asset = await this.asset(db, lease.ownerId, input.assetId, "write");
        if (asset.version !== input.expectedVersion) throw new GeneralAgentError("SKILL_VERSION_CONFLICT", `技能已更新为版本 ${asset.version}，请读取后再修改`, 409);
        const previous = await this.version(db, asset, asset.version);
        await db.query("INSERT INTO asset_version(asset_id,version,content,created_by) VALUES($1,$2,$3,$4) ON CONFLICT(asset_id,version) DO NOTHING", [asset.id, asset.version, snapshot(previous), lease.ownerId]);
        if (input.kind === "restore") pack = await this.version(db, asset, input.restoreVersion!);
        if (!pack || pack.manifest.id !== previous.manifest.id) throw new GeneralAgentError("SKILL_ID_CHANGED", "更新不能更换技能稳定id，请另存为新技能", 409);
        const updated = await db.query("UPDATE asset SET title=$2,summary=$3,version=version+1,review_status='pending',updated_at=clock_timestamp() WHERE id=$1 RETURNING id,version,slug,title,summary",
          [asset.id, pack.manifest.name, pack.manifest.description]);
        asset = updated.rows[0];
      } else {
        if (!pack) throw new GeneralAgentError("INVALID_SKILL_PACKAGE", "缺少待保存的技能包", 400);
        const inserted = await db.query(`INSERT INTO asset(type,slug,title,summary,creator_user_id,visibility,review_status)
          VALUES('skill',$1,$2,$3,$4,'private','pending') ON CONFLICT(type,slug,creator_user_id) DO NOTHING RETURNING id,version,slug,title,summary`,
        [pack.manifest.id, pack.manifest.name, pack.manifest.description, lease.ownerId]);
        if (!inserted.rowCount) throw new GeneralAgentError("SKILL_ALREADY_EXISTS", "你已有同名技能，请选择其assetId和当前版本进行更新", 409);
        asset = inserted.rows[0];
      }
      await db.query("UPDATE asset SET catalog_group=$2 WHERE id=$1 AND ($3 OR catalog_group='')", [asset.id, skillCatalogGroup(pack.manifest), pack.manifest.catalogGroup !== undefined]);
      const historical = input.kind === "restore" ? pack.assetMetadata : undefined;
      const restoredMetadata = historical ? {
        ...(historical.creation_domains !== undefined ? { creationDomains: historical.creation_domains } : {}),
        ...(historical.application_scenes !== undefined ? { applicationScenes: historical.application_scenes } : {}),
        ...(historical.output_modalities !== undefined ? { outputModalities: historical.output_modalities } : {}),
        ...(historical.presentation !== undefined ? { presentation: historical.presentation } : {}),
      } : {};
      await writeSkillTaxonomy(db, asset.id, { ...pack.manifest, ...restoredMetadata });
      const savedMetadata = (await db.query(`SELECT id::text,version,slug,title,summary,source,subtype,catalog_group,creation_domains,application_scenes,output_modalities,presentation,cover_key FROM asset WHERE id=$1`, [asset.id])).rows[0];
      await db.query("DELETE FROM asset_content WHERE asset_id=$1", [asset.id]);
      for (const file of pack.files) await db.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,$2,$3)", [asset.id, file.path, file.content]);
      const versionSnapshot = { ...snapshot(pack, savedMetadata), ...(validation ? { validation: { trialId: validation.trialId, evidenceHash: validation.evidenceHash, childRunId: validation.childRunId, quality: "not_scored" } } : {}),
        ...(input.kind === "restore" ? { restoredFromVersion: input.restoreVersion } : {}) };
      await db.query("INSERT INTO asset_version(asset_id,version,content,changelog,created_by) VALUES($1,$2,$3,$4,$5)", [asset.id, asset.version, versionSnapshot, input.changelog, lease.ownerId]);
      await db.query("INSERT INTO user_asset_subscription(user_id,asset_id,source,enabled) VALUES($1,$2,'user',true) ON CONFLICT(user_id,asset_id) DO NOTHING", [lease.ownerId, asset.id]);
      if (agent) {
        await this.asset(db, lease.ownerId, String(asset.id), "load");
        const skillAssetIds = SkillAssetIdsSchema.parse([...new Set([...readAgentSkillAssetIds(agent.profile_extra), String(asset.id)])]);
        await db.query(`UPDATE ${agent.table} SET profile_extra=jsonb_set(profile_extra,'{skillAssetIds}',$2::jsonb),updated_at=now() WHERE id=$1`, [agent.id, JSON.stringify(skillAssetIds)]);
      }
      await db.query(`INSERT INTO agent_skill_operation(run_id,step_key,owner_id,session_id,kind,input_hash,asset_id,version,package_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [lease.id, callId, lease.ownerId, lease.sessionId, input.kind, input.inputHash, asset.id, asset.version, pack.packageHash]);
      await this.lease(db, lease);
      return { assetId: String(asset.id), version: asset.version, packageHash: pack.packageHash };
    });
  }
  async load(ownerId: string, assetId: string, version?: number) {
    return this.transaction(async db => {
      const asset = await this.asset(db, ownerId, assetId, "load"); const selected = version ?? asset.version;
      const pack = await this.version(db, asset, selected);
      return { assetId: String(asset.id), version: selected, packageHash: pack.packageHash,
        metadataSource: pack.assetMetadataFromVersion && pack.assetMetadata?.creation_domains !== undefined ? "version_snapshot" : pack.manifest.creationDomains !== undefined ? "skill_manifest" : "current_asset_fallback",
        manifest: { ...pack.manifest, ...skillTaxonomy(selectedMetadata(asset, pack.assetMetadataFromVersion ? pack.assetMetadata : undefined, pack.manifest)) }, files: pack.files };
    }, true);
  }
  private async readFile(db: PoolClient, asset: { id: string; version: number; slug: string; title: string; summary: string }, version: number, path: string, cursor = 0, maxChars?: number) {
    Version.parse(version);
    const archived = (await db.query(`SELECT content->>'format' AS format, content->>'packageHash' AS package_hash,
      content->>'sha256' AS sha256, content->'asset' AS asset FROM asset_version WHERE asset_id=$1 AND version=$2`, [asset.id, version])).rows[0];
    if (!archived && version !== asset.version) throw new GeneralAgentError("SKILL_VERSION_NOT_FOUND", "指定技能版本不存在", 404);
    if (archived && !["skoob-skill-package-v1", "skoob-capability-files-v1"].includes(archived.format)) throw new GeneralAgentError("SKILL_INTEGRITY", "技能版本快照不可读取", 409);
    const body = archived ? "file->>'content'" : "content", filePath = archived ? "file->>'path'" : "path";
    const args: unknown[] = archived ? [asset.id, version, path] : [asset.id, path];
    const pathParam = args.length;
    const page = maxChars === undefined ? body : `substring(${body} FROM $${pathParam + 1}::int+1 FOR $${pathParam + 2}::int)`;
    if (maxChars !== undefined) args.push(cursor, maxChars);
    // SQL projects only the requested body/page; other files contribute paths only.
    const files = (await db.query(`SELECT ${filePath} AS path,
      CASE WHEN ${filePath}=$${pathParam} THEN ${page} END AS content,
      CASE WHEN ${filePath}=$${pathParam} THEN char_length(${body}) END AS total_length,
      CASE WHEN ${filePath}=$${pathParam} THEN encode(sha256(convert_to(${body},'UTF8')),'hex') END AS sha256
      FROM ${archived ? "asset_version, LATERAL jsonb_array_elements(content->'files') file" : "asset_content"}
      WHERE asset_id=$1 ${archived ? "AND version=$2" : ""} AND ($${pathParam}='SKILL.md' OR ${filePath}=$${pathParam}) ORDER BY path`, args)).rows;
    const file = files.find(file => file.path === path);
    if (!file) throw new GeneralAgentError("SKILL_RESOURCE_NOT_FOUND", "指定版本中没有这份文件", 404);
    return { assetId: String(asset.id), version, packageHash: archived?.package_hash ?? archived?.sha256 ?? undefined,
      metadataSource: archived?.asset?.creation_domains !== undefined ? "version_snapshot" : "current_asset_fallback",
      metadata: archived?.asset ?? asset, versionMetadata: archived?.asset, file, resources: files.filter(file => file.path !== "SKILL.md").map(file => ({ path: String(file.path) })) };
  }
  async loadInstructions(ownerId: string, assetId: string, version?: number) {
    return this.transaction(async db => {
      const asset = await this.asset(db, ownerId, assetId, "read");
      const read = await this.readFile(db, asset, version ?? asset.version, "SKILL.md");
      const raw = String(read.file.content), normalized = raw.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
      const body = /^---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(normalized)?.[1]?.trim() ?? raw;
      const declaration = parseSkillDeclaration(normalized);
      const manifest = { triggers: [], sessionKinds: [], promptPacks: [], toolHints: [], contextNeeds: [],
        ...legacyManifest(read.metadata), whenToUse: read.metadata.summary || read.metadata.title, source: "db" as const,
        ...declaration, ...await skillPresentationView(selectedMetadata(asset, read.versionMetadata, declaration)), body };
      return { assetId: read.assetId, version: read.version, packageHash: read.packageHash, metadataSource: read.metadataSource === "version_snapshot" ? "version_snapshot" : declaration?.creationDomains !== undefined ? "skill_manifest" : "current_asset_fallback", manifest, instructions: raw, resources: read.resources };
    }, true);
  }
  async readResource(ownerId: string, assetId: string, version: number, path: string, cursor = 0, maxChars = 12000) {
    z.object({ path: z.string().min(1).max(512), cursor: z.number().int().nonnegative(), maxChars: z.number().int().min(1).max(24000) }).parse({ path, cursor, maxChars });
    return this.transaction(async db => {
      const asset = await this.asset(db, ownerId, assetId, "read"), read = await this.readFile(db, asset, version, path, cursor, maxChars);
      const content = String(read.file.content), length = Number(read.file.total_length);
      if (cursor > length) throw new GeneralAgentError("INVALID_CURSOR", "资源读取位置超出正文", 400);
      const end = Math.min(length, cursor + maxChars);
      return { assetId: read.assetId, version, packageHash: read.packageHash, path, sha256: read.file.sha256,
        content, start: cursor, end, truncated: end < length, nextCursor: end < length ? end : null };
    }, true);
  }
  private async resolveReference(ownerId: string, reference: string) {
    if (Id.safeParse(reference).success) return reference;
    const rows = (await this.pool.query(`SELECT id::text FROM asset WHERE type='skill' AND slug=$1
      AND (creator_user_id=$2 OR (visibility IN ('public','unlisted') AND review_status='approved')) LIMIT 2`, [reference, ownerId])).rows;
    return rows.length === 1 ? rows[0].id as string : undefined;
  }
  async uninstall(ownerId: string, reference: string) {
    const assetId = await this.resolveReference(ownerId, reference);
    const result = assetId ? await this.pool.query("DELETE FROM user_asset_subscription WHERE user_id=$1 AND asset_id=$2", [ownerId, assetId]) : undefined;
    return { ok: true, changed: Boolean(result?.rowCount), assetId,
      ...(!result?.rowCount ? { message: "这份技能没有装载关系，已跳过。" } : {}) };
  }
  async install(ownerId: string, reference: string) {
    const assetId = await this.resolveReference(ownerId, reference);
    const skipped = { ok: true, changed: false, message: "这份技能暂不可用，已跳过。" };
    if (!assetId || (await this.pool.query("SELECT type FROM asset WHERE id=$1", [assetId])).rows[0]?.type !== "skill") return skipped;
    try { await subscribeCapability({ userId: ownerId, assetId, source: "user" }); }
    catch (error) {
      if (error instanceof GeneralAgentError && error.code === "CAPABILITY_FORBIDDEN") return skipped;
      throw error;
    }
    await recordInstallOnce(ownerId, assetId).catch(() => undefined);
    return { ok: true, changed: true, assetId };
  }
  async installDefaults(ownerId: string) {
    return subscribeBuiltins(ownerId, "skill");
  }
  async market(ownerId: string | null, filter: SkillDirectoryFilter = {}) {
    const [assets, subscriptions] = await Promise.all([
      this.pool.query(`SELECT id,slug,title,summary,version,source,subtype,catalog_group,creator_user_id,creator_name,updated_at,creation_domains,application_scenes,output_modalities,presentation,cover_key FROM asset
        WHERE type='skill' AND ((visibility='public' AND review_status='approved') OR creator_user_id=$1)
        AND ($2::text IS NULL OR creation_domains @> ARRAY[$2]::text[] OR creation_domains @> ARRAY['general']::text[])
        AND ($3::text IS NULL OR application_scenes @> ARRAY[$3]::text[])
        AND ($4::text IS NULL OR output_modalities @> ARRAY[$4]::text[]) ORDER BY id`, [ownerId, filter.domain ?? null, filter.scene ?? null, filter.output ?? null]),
      this.pool.query("SELECT asset_id,enabled FROM user_asset_subscription WHERE user_id=$1", [ownerId]),
    ]);
    const installed = new Set(subscriptions.rows.filter(row => row.enabled).map(row => String(row.asset_id)));
    const counts = await installCountsByAssetIds(assets.rows.map(row => String(row.id)));
    const entries = await Promise.all(assets.rows.map(async row => ({ assetId: String(row.id), id: row.slug, version: Number(row.version), name: row.title,
      ...await skillPresentationView(row),
      catalogGroup: skillCatalogGroup({ id: row.slug, catalogGroup: row.catalog_group }), description: row.summary,
      whenToUse: row.summary, source: row.source === "builtin" ? "builtin" : row.creator_user_id === ownerId ? "project" : "external",
      updatedAt: row.updated_at, installed: installed.has(String(row.id)), installs: counts.get(String(row.id)) ?? 0,
      isMine: row.creator_user_id !== null && row.creator_user_id === ownerId,
      creatorName: row.creator_name ?? undefined, subtype: row.subtype ?? "" })));
    // 热榜：安装人数降序（买家投票），同数按更新时间新者靠前；creator 的私产不参榜（还没发布）。
    // updated_at 是 pg 的 Date：String() 会得到「Tue Oct 14 2026」星期名打头的本地格式，
    // 字典序≠时间序——必须先 ISO 化再比。
    const isoTime = (value: unknown) => value instanceof Date ? value.toISOString() : String(value ?? "");
    entries.sort((left, right) => right.installs - left.installs
      || isoTime(right.updatedAt).localeCompare(isoTime(left.updatedAt))
      || left.id.localeCompare(right.id));
    return entries;
  }
  /** Selection reads only identity and version metadata; the model loads the package when needed. */
  async describe(ownerId: string, assetId: string, version?: number, options: { readonly selected?: boolean } = {}) {
    return this.transaction(async db => {
      const asset = await this.asset(db, ownerId, assetId, options.selected ? "load" : "catalog");
      const selected = version === undefined ? asset.version : Version.parse(version);
      const archived = (await db.query(`SELECT content->'asset' AS asset,
        (SELECT CASE WHEN ltrim(file->>'content',chr(65279)) LIKE '---%' THEN
          split_part(replace(ltrim(file->>'content',chr(65279)),chr(13)||chr(10),chr(10)),chr(10)||'---',1)||chr(10)||'---'
        ELSE '' END FROM jsonb_array_elements(content->'files') file WHERE file->>'path'='SKILL.md' LIMIT 1) AS frontmatter
        FROM asset_version WHERE asset_id=$1 AND version=$2`, [assetId, selected])).rows[0];
      if (!archived && selected !== asset.version) throw new GeneralAgentError("SKILL_VERSION_NOT_FOUND", "指定技能版本没有可读取的快照", 404);
      const metadata = archived?.asset ?? asset;
      const current = !archived ? (await db.query(`SELECT CASE WHEN ltrim(content,chr(65279)) LIKE '---%' THEN
        split_part(replace(ltrim(content,chr(65279)),chr(13)||chr(10),chr(10)),chr(10)||'---',1)||chr(10)||'---'
        ELSE '' END AS frontmatter FROM asset_content WHERE asset_id=$1 AND path='SKILL.md'`, [assetId])).rows[0] : undefined;
      const declaration = parseSkillDeclaration(archived?.frontmatter ?? current?.frontmatter ?? "");
      return { assetId: String(asset.id), version: selected,
        metadataSource: metadata.creation_domains !== undefined && archived?.asset ? "version_snapshot" : declaration?.creationDomains !== undefined ? "skill_manifest" : "current_asset_fallback",
        manifest: { triggers: [], sessionKinds: [], promptPacks: [], toolHints: [], contextNeeds: [], ...declaration,
          id: metadata.slug ?? asset.slug, name: declaration?.name ?? metadata.title ?? asset.title, description: declaration?.description ?? (metadata.summary || asset.summary || asset.title),
          whenToUse: declaration?.whenToUse ?? (metadata.summary || asset.summary || asset.title), ...await skillPresentationView(selectedMetadata(asset, archived?.asset, declaration)), source: "db" as const, body: "" } };
    }, true);
  }
  async pinSelection(lease: GeneralRunLease, assetId: string, requestedVersion?: number) {
    if (requestedVersion !== undefined) Version.parse(requestedVersion);
    return this.transaction(async db => {
      await this.lease(db, lease);
      const asset = await this.asset(db, lease.ownerId, assetId, "selection");
      const checkpoint = (await db.query("SELECT checkpoint FROM agent_run WHERE slug=$1", [lease.id])).rows[0].checkpoint;
      const bindings = z.array(z.object({ assetId: Id, version: Version, packageHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).parse(checkpoint.skillSelections ?? []);
      const previous = bindings.find(binding => binding.assetId === assetId);
      const selected = requestedVersion ?? previous?.version ?? asset.version;
      const pack = await this.version(db, asset, selected);
      if (previous && previous.version === selected && previous.packageHash !== pack.packageHash) throw new GeneralAgentError("SKILL_INTEGRITY", "运行中固定的技能版本内容发生变化，未改读其他内容", 409);
      // Legacy current packages may not have a full snapshot yet. Preserve the
      // actual files before recording a run reference to this immutable version.
      await db.query("INSERT INTO asset_version(asset_id,version,content,created_by) VALUES($1,$2,$3,$4) ON CONFLICT(asset_id,version) DO NOTHING", [asset.id, selected, snapshot(pack), lease.ownerId]);
      const binding = { assetId: String(asset.id), version: selected, packageHash: pack.packageHash };
      if (!previous || previous.version !== selected) await db.query("UPDATE agent_run SET checkpoint=jsonb_set(checkpoint,'{skillSelections}',$2::jsonb),revision=revision+1,updated_at=now() WHERE slug=$1", [lease.id, JSON.stringify([...bindings.filter(item => item.assetId !== assetId), binding])]);
      await this.lease(db, lease);
      return { ...binding, manifest: { ...pack.manifest, ...skillTaxonomy(selectedMetadata(asset, pack.assetMetadataFromVersion ? pack.assetMetadata : undefined, pack.manifest)) }, files: pack.files };
    });
  }
  async catalog(ownerId: string, filter: SkillDirectoryFilter = {}) {
    return this.transaction(async db => {
      const subscriptions = (await db.query("SELECT asset_id,enabled FROM user_asset_subscription WHERE user_id=$1", [ownerId])).rows;
      const enabledByAsset = new Map(subscriptions.map(row => [String(row.asset_id), row.enabled]));
      const rows = (await db.query(`SELECT id,slug,title,summary,version,subtype,creator_user_id,creator_name,catalog_group,source,creation_domains,application_scenes,output_modalities,presentation,cover_key FROM asset WHERE type='skill'
        AND (id=ANY($1::bigint[]) OR (catalog_group='strategist' AND (visibility='public' OR creator_user_id=$2)))
        AND (creator_user_id=$2 OR (visibility IN ('public','unlisted') AND review_status='approved'))
        AND ($3::text IS NULL OR creation_domains @> ARRAY[$3]::text[] OR creation_domains @> ARRAY['general']::text[])
        AND ($4::text IS NULL OR application_scenes @> ARRAY[$4]::text[])
        AND ($5::text IS NULL OR output_modalities @> ARRAY[$5]::text[]) ORDER BY id`,
      [subscriptions.map(row => row.asset_id), ownerId, filter.domain ?? null, filter.scene ?? null, filter.output ?? null])).rows;
      const declarations = rows.length ? (await db.query(`SELECT asset_id,
        CASE WHEN ltrim(content,chr(65279)) LIKE '---%' THEN
          split_part(replace(ltrim(content,chr(65279)),chr(13)||chr(10),chr(10)),chr(10)||'---',1)||chr(10)||'---'
        ELSE '' END AS frontmatter
        FROM asset_content WHERE asset_id=ANY($1::bigint[]) AND path='SKILL.md'`, [rows.map(row => row.id)])).rows : [];
      const metadata = new Map(declarations.map(row => [String(row.asset_id), parseSkillDeclaration(row.frontmatter)]));
      return Promise.all(rows.map(async row => ({ assetId: String(row.id), id: row.slug, title: row.title, description: row.summary || metadata.get(String(row.id))?.description || row.title,
        ...await skillPresentationView(row),
        declaration: metadata.get(String(row.id)), catalogGroup: skillCatalogGroup({ id: row.slug, catalogGroup: row.catalog_group }), version: row.version, creatorUserId: row.creator_user_id, creatorName: row.creator_name, source: row.source,
        subtype: row.subtype ?? "", enabled: enabledByAsset.get(String(row.id)) ?? true })));
    }, true);
  }
  async setEnabled(ownerId: string, assetId: string, enabled: boolean) {
    Id.parse(assetId); z.boolean().parse(enabled);
    return this.transaction(async db => {
      // A user can toggle an existing subscription; this does not grant access
      // to an unowned private asset or create a new marketplace subscription.
      const row = (await db.query("SELECT creator_user_id,visibility,review_status FROM asset WHERE id=$1 AND type='skill' FOR UPDATE", [assetId])).rows[0];
      if (!row || (row.creator_user_id !== ownerId && (row.visibility === "private" || row.review_status !== "approved"))) throw missing();
      const updated = await db.query("UPDATE user_asset_subscription SET enabled=$3 WHERE user_id=$1 AND asset_id=$2 RETURNING asset_id", [ownerId, assetId, enabled]);
      if (!updated.rowCount) throw missing();
      return { assetId, enabled };
    });
  }
}
