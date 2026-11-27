import { randomUUID } from "node:crypto";
import { requirePool, queryStrict } from "./pool.js";
import { readProductionMedia } from "./production-media-store.js";
import { listAgentMedia, readAgentMediaOwner } from "./agent-media-store.js";
import { PRODUCTION_VOICE_TEMPLATE_FORMAT as FORMAT, ProductionVoiceTemplateSchema,
  type ProductionVoiceTemplate, type ProductionVoiceTemplateDetail, type ProductionVoiceRecording } from "../production/voice-templates.js";

type Visibility = ProductionVoiceTemplateDetail["visibility"];
type Review = ProductionVoiceTemplateDetail["reviewStatus"];
type Asset = { id: string; version: number; creator_user_id: string | null; creator_name: string | null; visibility: Visibility; review_status: Review; voice_deleted_at: Date | null };
type Snapshot = { format: typeof FORMAT; template: ProductionVoiceTemplate; recordings: ProductionVoiceRecording[]; visibility: Visibility; reviewStatus: Review };
export class ProductionVoiceTemplateError extends Error {
  constructor(readonly code: "NOT_FOUND" | "VERSION_CONFLICT" | "INVALID_MEDIA" | "INVALID_PUBLICATION", message: string) { super(message); }
}
function snapshot(value: unknown): Snapshot | null {
  if (!value || typeof value !== "object" || (value as Snapshot).format !== FORMAT) return null;
  const raw = value as Snapshot, parsed = ProductionVoiceTemplateSchema.safeParse(raw.template);
  return parsed.success && Array.isArray(raw.recordings) ? { ...raw, template: parsed.data } : null;
}
function detail(asset: Asset, version: number, value: Snapshot, userId: string | null): ProductionVoiceTemplateDetail {
  return { ...value.template, assetId: String(asset.id), version, ownerId: asset.creator_user_id, creatorName: asset.creator_name,
    visibility: value.visibility, reviewStatus: value.reviewStatus, isOwner: Boolean(userId && asset.creator_user_id === userId), recordings: value.recordings };
}
function readable(asset: Asset, value: Snapshot, userId: string | null) {
  return Boolean(userId && asset.creator_user_id === userId) || (asset.visibility !== "private" && value.visibility !== "private" && value.reviewStatus === "approved");
}
async function freezeRecordings(ownerId: string, template: ProductionVoiceTemplate): Promise<ProductionVoiceRecording[]> {
  return Promise.all(template.references.map(async reference => {
    const ref = reference.source;
    let row: { objectKey: string | null; mediaType: string; contentType: string; fileName: string; byteSize: number | null; source: string; metadata?: { durationSeconds?: number } } | undefined;
    if (ref.kind === "agent_media") {
      const owner = await readAgentMediaOwner(ref.agentUid);
      if (owner?.ownerUserId === ownerId) row = (await listAgentMedia(ref.agentUid)).find(media => media.id === ref.mediaId);
    } else {
      const project = (await queryStrict<{ id: string }>("SELECT id::text FROM production_project WHERE id=$1 AND owner_user_id=$2", [ref.projectId, ownerId]))[0];
      if (project) row = await readProductionMedia(ownerId, ref.projectId, ref.mediaId) ?? undefined;
    }
    if (!row?.objectKey || row.mediaType !== "audio") throw new ProductionVoiceTemplateError("INVALID_MEDIA", "声音参考须为作者拥有的角色或工程音频原件；音色编号不能当作录音。");
    const durationSeconds = row.metadata?.durationSeconds ?? null;
    if (durationSeconds !== null && (reference.startSeconds !== undefined && reference.startSeconds >= durationSeconds || reference.endSeconds !== undefined && reference.endSeconds > durationSeconds)) {
      throw new ProductionVoiceTemplateError("INVALID_MEDIA", "所选录音区间超过原件实际时长，原录音未修改。");
    }
    return { ...reference, objectKey: row.objectKey, mediaType: "audio" as const, contentType: row.contentType,
      fileName: row.fileName, byteSize: row.byteSize, durationSeconds, sourceLabel: row.source };
  }));
}
/** Reuses the existing asset publication boundary; private drafts may retain incomplete material. */
function assertPublishable(template: ProductionVoiceTemplate) {
  if (/(?:X-Amz-Signature|X-Amz-Credential|[?&](?:access_token|signature|token)=|(?:api[_-]?key|authorization|password|secret)\s*[:=]\s*["']?\S+|(?:^|[\s"'])(?:\/Users\/|\/home\/|[A-Za-z]:\\)|file:\/\/)/iu.test(JSON.stringify(template))) {
    throw new ProductionVoiceTemplateError("INVALID_PUBLICATION", "发布内容含凭据、签名地址或本机路径；私有声音草稿仍保留。");
  }
}
type SaveVoiceTemplateInput = { ownerId: string; creatorName?: string; assetId?: string; baseVersion?: number;
  template: ProductionVoiceTemplate; changelog?: string; imported?: readonly ProductionVoiceRecording[] };
export async function saveProductionVoiceTemplate(input: SaveVoiceTemplateInput): Promise<ProductionVoiceTemplateDetail> {
  return saveVoiceTemplate(input);
}

async function saveVoiceTemplate(input: SaveVoiceTemplateInput, recordingSlug?: string): Promise<ProductionVoiceTemplateDetail> {
  const template = ProductionVoiceTemplateSchema.parse(input.template);
  const base = input.assetId && input.baseVersion
    ? await readProductionVoiceTemplate(input.assetId, input.baseVersion, input.ownerId)
    : null;
  const ownedBase = base?.isOwner ? base : null;
  const sameReferences = ownedBase && JSON.stringify(ownedBase.references) === JSON.stringify(template.references);
  const recordings = sameReferences ? [...ownedBase.recordings] : await freezeRecordings(input.ownerId, template);
  if (!sameReferences && ownedBase) recordings.push(...ownedBase.recordings.filter(recording => recording.source.kind === "voice_import"));
  const db = await requirePool().connect();
  try {
    await db.query("BEGIN");
    let asset: Asset;
    if (input.assetId) {
      const current = (await db.query<Asset>("SELECT * FROM asset WHERE id=$1 AND type='voice_template' AND creator_user_id=$2 AND voice_deleted_at IS NULL FOR UPDATE", [input.assetId, input.ownerId])).rows[0];
      if (!current) throw new ProductionVoiceTemplateError("NOT_FOUND", "声音模板不存在或无权修改。");
      if (current.version !== input.baseVersion) throw new ProductionVoiceTemplateError("VERSION_CONFLICT", "声音模板已有新版本，请重新读取；当前编辑内容保留。");
      asset = (await db.query<Asset>("UPDATE asset SET title=$2,summary=$3,tags=$4,version=version+1,review_status='pending',review_reason=NULL,updated_at=now() WHERE id=$1 RETURNING *", [current.id, template.title, template.summary, template.tags])).rows[0]!;
    } else {
      const slug = recordingSlug ?? `voice-${randomUUID()}`;
      const inserted = (await db.query<Asset>(`INSERT INTO asset(type,subtype,slug,title,summary,tags,creator_user_id,creator_name,visibility,review_status,source)
        VALUES('voice_template','production_voice',$1,$2,$3,$4,$5,$6,'private','pending','user')
        ON CONFLICT(type,slug,creator_user_id) DO NOTHING RETURNING *`, [slug, template.title, template.summary, template.tags, input.ownerId, input.creatorName ?? null])).rows[0];
      if (!inserted) {
        const current = (await db.query<Asset>("SELECT * FROM asset WHERE type='voice_template' AND slug=$1 AND creator_user_id=$2", [slug, input.ownerId])).rows[0];
        const version = current && (await db.query<{ content: unknown }>("SELECT content FROM asset_version WHERE asset_id=$1 AND version=$2", [current.id, current.version])).rows[0];
        const saved = snapshot(version?.content);
        if (!current || !saved) throw new ProductionVoiceTemplateError("NOT_FOUND", "录音的音色索引暂不可读取。");
        await db.query("COMMIT");
        return detail(current, current.version, saved, input.ownerId);
      }
      asset = inserted;
    }
    const saved: Snapshot = { format: FORMAT, template, recordings: [...recordings, ...(input.imported ?? [])], visibility: "private", reviewStatus: "pending" };
    await db.query("UPDATE asset SET creation_domains=$2,application_scenes=$3,output_modalities=$4,tags=$5 WHERE id=$1", [asset.id, template.creationDomains, template.applicationScenes, ["audio"], [...template.tags, ...(template.language ? [`voice-language:${template.language}`] : [])]]);
    await db.query("INSERT INTO asset_content(asset_id,path,content,updated_at) VALUES($1,'voice-template.json',$2,now()) ON CONFLICT(asset_id,path) DO UPDATE SET content=EXCLUDED.content,updated_at=now()", [asset.id, JSON.stringify(template)]);
    await db.query("INSERT INTO asset_version(asset_id,version,content,changelog,created_by) VALUES($1,$2,$3::jsonb,$4,$5)", [asset.id, asset.version, JSON.stringify(saved), input.changelog ?? "声音模板版本", input.ownerId]);
    await db.query("COMMIT");
    return detail(asset, asset.version, saved, input.ownerId);
  } catch (error) { await db.query("ROLLBACK").catch(() => undefined); throw error; } finally { db.release(); }
}

/** A private, reusable entry pointing at the same authorized Agent recording. */
export async function indexAgentVoiceRecording(input: { ownerId: string; agentUid: string; mediaId: number; name: string; transcript?: string }) {
  const template = ProductionVoiceTemplateSchema.parse({
    title: `${input.name} · 角色录音`,
    references: [{ source: { kind: "agent_media", agentUid: input.agentUid, mediaId: input.mediaId }, transcript: input.transcript }],
  });
  return saveVoiceTemplate({ ownerId: input.ownerId, template }, `agent-recording-${input.mediaId}`);
}
export async function readProductionVoiceTemplate(assetId: string, version: number | undefined, userId: string | null): Promise<ProductionVoiceTemplateDetail | null> {
  const asset = (await queryStrict<Asset>("SELECT * FROM asset WHERE id=$1 AND type='voice_template'", [assetId]))[0];
  if (!asset || (asset.voice_deleted_at && version === undefined)) return null;
  // Fixed references remain exact; the directory/default reader uses the latest
  // version visible to that reader, rather than hiding a publication behind a draft.
  const rows = await queryStrict<{ version: number; content: unknown }>(`SELECT version,content FROM asset_version
    WHERE asset_id=$1 AND content->>'format'=$2 ${version === undefined ? "" : "AND version=$3"} ORDER BY version DESC`,
    version === undefined ? [assetId, FORMAT] : [assetId, FORMAT, version]);
  for (const row of rows) {
    const saved = snapshot(row.content);
    if (saved && readable(asset, saved, userId)) return detail(asset, row.version, saved, userId);
  }
  return null;
}
export async function listProductionVoiceTemplates(input: { userId: string | null; scope?: "public" | "mine" | "trash"; search?: string;
  creationDomain?: string; applicationScene?: string; language?: string; cursor?: string; limit?: number }) {
  const personal = input.scope === "mine" || input.scope === "trash";
  if (personal && !input.userId) return { items: [], nextCursor: null };
  // Asset visibility is the author-controlled boundary. Review/content filters
  // belong to the visible version: the asset's current title/tags may be private edits.
  const assets = await queryStrict<Asset>(`SELECT id::text,version,creator_user_id,creator_name,visibility,review_status,voice_deleted_at FROM asset
    WHERE type='voice_template' AND ${personal ? "creator_user_id=$1" : "visibility='public'"}
      AND voice_deleted_at IS ${input.scope === "trash" ? "NOT NULL" : "NULL"}`, personal ? [input.userId] : []);
  if (!assets.length) return { items: [], nextCursor: null };
  const params: unknown[] = [assets.map(asset => asset.id), FORMAT], clauses: string[] = [];
  const add = (make: (parameter: string) => string, value: unknown) => { params.push(value); clauses.push(make(`$${params.length}`)); };
  if (input.cursor) add(p => `asset_id<${p}::bigint`, input.cursor);
  if (input.creationDomain) add(p => `(content#>'{template,creationDomains}' ? ${p} OR content#>'{template,creationDomains}' ? 'general')`, input.creationDomain);
  if (input.applicationScene) add(p => `content#>'{template,applicationScenes}' ? ${p}`, input.applicationScene);
  if (input.search?.trim()) add(p => `(content#>>'{template,title}' ILIKE ${p} OR content#>>'{template,summary}' ILIKE ${p} OR (content#>'{template,tags}')::text ILIKE ${p})`, `%${input.search.trim()}%`);
  if (input.language) add(p => `content#>>'{template,language}'=${p}`, input.language);
  const limit = input.limit ?? 40; params.push(limit + 1);
  const versions = await queryStrict<{ asset_id: string; version: number; content: unknown }>(`SELECT * FROM (
    SELECT DISTINCT ON(asset_id) asset_id,version,content FROM asset_version
    WHERE asset_id=ANY($1::bigint[]) AND content->>'format'=$2
      AND ${personal ? "TRUE" : "content->>'visibility'='public' AND content->>'reviewStatus'='approved'"}
    ORDER BY asset_id,version DESC
  ) visible ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY asset_id DESC LIMIT $${params.length}`, params);
  const byId = new Map(assets.map(asset => [String(asset.id), asset]));
  const items = versions.slice(0, limit).flatMap(row => {
    const asset = byId.get(String(row.asset_id)), saved = snapshot(row.content);
    return asset && saved && readable(asset, saved, input.userId) ? [detail(asset, row.version, saved, input.userId)] : [];
  });
  return { items, nextCursor: versions.length > limit ? String(versions[limit - 1]!.asset_id) : null };
}
async function publication(input: { assetId: string; ownerId?: string; version: number; visibility?: Visibility; reviewStatus?: Review; reason?: string }) {
  const db = await requirePool().connect();
  try {
    await db.query("BEGIN");
    const asset = (await db.query<Asset>("SELECT * FROM asset WHERE id=$1 AND type='voice_template' FOR UPDATE", [input.assetId])).rows[0];
    if (!asset || asset.voice_deleted_at || input.ownerId && asset.creator_user_id !== input.ownerId) throw new ProductionVoiceTemplateError("NOT_FOUND", "声音模板不存在或无权修改。");
    if (asset.version !== input.version) throw new ProductionVoiceTemplateError("VERSION_CONFLICT", "声音模板已有新版本，请重新读取后提交。");
    const row = (await db.query<{ content: unknown }>("SELECT content FROM asset_version WHERE asset_id=$1 AND version=$2 FOR UPDATE", [asset.id, input.version])).rows[0];
    const saved = snapshot(row?.content);
    if (!saved) throw new ProductionVoiceTemplateError("NOT_FOUND", "声音模板版本不存在。");
    if (input.visibility && input.visibility !== "private" || input.reviewStatus === "approved") assertPublishable(saved.template);
    const updated = { ...saved, ...(input.visibility ? { visibility: input.visibility } : {}), ...(input.reviewStatus ? { reviewStatus: input.reviewStatus } : {}) };
    await db.query("UPDATE asset SET visibility=$2,review_status=$3,review_reason=$4,updated_at=now() WHERE id=$1", [asset.id, input.visibility ?? asset.visibility, input.reviewStatus ?? asset.review_status, input.reason ?? null]);
    await db.query("UPDATE asset_version SET content=$3::jsonb WHERE asset_id=$1 AND version=$2", [asset.id, input.version, JSON.stringify(updated)]);
    await db.query("COMMIT");
    return detail(asset, input.version, updated, input.ownerId ?? null);
  } catch (error) { await db.query("ROLLBACK").catch(() => undefined); throw error; } finally { db.release(); }
}
export const setProductionVoiceTemplateVisibility = (assetId: string, ownerId: string, version: number, visibility: Visibility) => publication({ assetId, ownerId, version, visibility });
export const reviewProductionVoiceTemplate = (assetId: string, version: number, reviewStatus: "approved" | "rejected", reason?: string) => publication({ assetId, version, reviewStatus, reason });
export async function setProductionVoiceTemplateDeleted(assetId: string, ownerId: string, deleted: boolean): Promise<void> {
  const rows = await queryStrict<{ id: string }>(`UPDATE asset
    SET voice_deleted_at = CASE WHEN $3::boolean THEN COALESCE(voice_deleted_at, now()) ELSE NULL END
    WHERE id=$1 AND creator_user_id=$2 AND type='voice_template' RETURNING id`, [assetId, ownerId, deleted]);
  if (!rows.length) throw new ProductionVoiceTemplateError("NOT_FOUND", "音色不存在或无权管理。");
}
export async function listProductionVoiceTemplateVersions(assetId: string, userId: string | null) {
  const asset = (await queryStrict<Asset>("SELECT * FROM asset WHERE id=$1 AND type='voice_template'", [assetId]))[0];
  if (!asset || asset.voice_deleted_at) return [];
  const versions = await queryStrict<{ version: number; content: unknown; changelog: string; created_at: Date | string }>("SELECT version,content,changelog,created_at FROM asset_version WHERE asset_id=$1 ORDER BY version DESC", [assetId]);
  return versions.filter(row => { const saved = snapshot(row.content); return saved && readable(asset, saved, userId); }).map(row => ({ version: row.version, changelog: row.changelog, createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at }));
}
