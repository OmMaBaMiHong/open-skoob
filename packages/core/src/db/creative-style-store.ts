import { randomUUID } from "node:crypto";
import type { SkillCreationDomain } from "@skoob/engine-contracts";
import { requirePool, queryStrict } from "./pool.js";
import {
  CREATIVE_STYLE_FORMAT as FORMAT, CREATIVE_STYLE_SUBTYPE as SUBTYPE, CreativeStyleDefinitionSchema,
  type CreativeStyleDefinition, type CreativeStyleDetail, type CreativeStyleSummary, type CreativeStyleDimension,
  type CreativeStyleOutputModality, type CreativeStylePage, type CreativeStyleFacets, type CreativeStylePresentation,
} from "../creative-styles/creative-styles.js";

type Visibility = CreativeStyleDetail["visibility"];
type Review = CreativeStyleDetail["reviewStatus"];
type Source = CreativeStyleDetail["source"]["kind"];
type Asset = { id: string; version: number; creator_user_id: string | null; creator_name: string | null; source: Source; visibility: Visibility; review_status: Review; cover_key?: string };
type Snapshot = { format: typeof FORMAT; style: CreativeStyleDefinition; ownerId: string | null; creatorName: string | null; source: Source; visibility: Visibility; reviewStatus: Review };
type LibraryPreference = { favorites?: Record<string, { savedAt: string }>; recentApplied?: Record<string, { version: number; usedAt: string; creationDomain?: SkillCreationDomain }> };
type Query = { query<T=Record<string,unknown>>(sql:string,params?:unknown[]):Promise<{rows:T[]}> };
const SCOPE = "creative_library";
export class CreativeStyleError extends Error {
  constructor(readonly code: "NOT_FOUND" | "VERSION_CONFLICT" | "INVALID_MEDIA", message: string) { super(message); }
}
export interface CreativeStyleListInput {
  userId: string | null; scope?: "all" | "mine" | "favorites" | "recent";
  domain?: SkillCreationDomain; modality?: CreativeStyleOutputModality; dimension?: CreativeStyleDimension;
  category?: string; family?: string; q?: string; cursor?: string; limit?: number;
}
function snapshot(raw: unknown): Snapshot | null {
  if (!raw || typeof raw !== "object" || (raw as Snapshot).format !== FORMAT) return null;
  const value = raw as Snapshot, parsed = CreativeStyleDefinitionSchema.safeParse(value.style);
  return parsed.success ? { ...value, style: parsed.data } : null;
}
async function preferences(userId: string | null): Promise<LibraryPreference> {
  if (!userId) return {};
  return (await queryStrict<{ value: LibraryPreference }>("SELECT value FROM user_preference WHERE user_id=$1 AND scope=$2", [userId,SCOPE]))[0]?.value ?? {};
}
function storedPresentation(value: CreativeStylePresentation): CreativeStylePresentation {
  const clean = <T extends { objectKey?: string; url?: string; posterKey?: string; posterUrl?: string }>(item: T): T => {
    const result = { ...item };
    if (result.objectKey) delete result.url;
    if (result.posterKey) delete result.posterUrl;
    return result;
  };
  return { ...value, ...(value.cover ? { cover: clean(value.cover) } : {}), samples: value.samples.map(clean), media: value.media.map(clean) };
}
function mediaKeys(value: CreativeStylePresentation): string[] {
  return [...new Set([value.cover?.objectKey,...value.samples.flatMap(item=>[item.objectKey,item.posterKey]),...value.media.flatMap(item=>[item.objectKey,item.posterKey])].filter((key):key is string=>Boolean(key)))];
}
/** Signing a supplied key must follow the same ownership facts as the source media. */
async function authorizeMedia(db:Query,ownerId:string|null,presentation:CreativeStylePresentation,previous?:CreativeStylePresentation) {
  if (!ownerId) return; // owner=null is used only by trusted internal platform seeds.
  const kept=new Set(previous ? mediaKeys(previous) : []), keys=mediaKeys(presentation).filter(key=>!kept.has(key));
  if (!keys.length) return;
  const covers=(await db.query<{cover_key:string}>("SELECT cover_key FROM asset WHERE creator_user_id=$1 AND cover_key=ANY($2::text[])",[ownerId,keys])).rows;
  const production=(await db.query<{object_key:string}>("SELECT object_key FROM production_media WHERE owner_user_id=$1 AND object_key=ANY($2::text[])",[ownerId,keys])).rows;
  const agentMedia=(await db.query<{agent_id:string;object_key:string}>("SELECT agent_id::text,object_key FROM agent_media WHERE object_key=ANY($1::text[])",[keys])).rows;
  const agents=agentMedia.length ? (await db.query<{id:string}>("SELECT id::text FROM agent WHERE owner_user_id=$1 AND id=ANY($2::bigint[])",[ownerId,agentMedia.map(item=>item.agent_id)])).rows : [];
  const ownedAgents=new Set(agents.map(item=>item.id));
  const allowed=new Set([...covers.map(item=>item.cover_key),...production.map(item=>item.object_key),...agentMedia.filter(item=>ownedAgents.has(item.agent_id)).map(item=>item.object_key)]);
  if (keys.some(key=>!allowed.has(key))) throw new CreativeStyleError("INVALID_MEDIA","风格素材必须来自自己的封面、Agent图库或制作工程；公开案例可使用明确的公开链接。");
}
function canRead(asset: Asset, value: Snapshot, userId: string | null): boolean {
  return Boolean(userId && asset.creator_user_id === userId) || (asset.visibility !== "private" && value.visibility !== "private" && value.reviewStatus === "approved");
}
function detail(asset: Asset, version: number, value: Snapshot, userId: string | null, pref: LibraryPreference): CreativeStyleDetail {
  const presentation = { ...value.style.presentation };
  if (asset.version === version && asset.cover_key) presentation.cover = { objectKey: asset.cover_key };
  return { ...value.style, presentation, assetId: String(asset.id), version, ownerId: value.ownerId, creatorName: value.creatorName,
    source: { kind: value.source, ...(value.style.provenance.label ? { label: value.style.provenance.label } : {}), ...(value.style.provenance.url ? { url: value.style.provenance.url } : {}) },
    visibility: value.visibility, reviewStatus: value.reviewStatus, isOwner: Boolean(userId && asset.creator_user_id === userId),
    isFavorite: Boolean(pref.favorites?.[asset.id]), lastUsed: pref.recentApplied?.[asset.id]?.usedAt ?? null };
}
export async function readCreativeStyle(assetId: string, version: number | undefined, userId: string | null): Promise<CreativeStyleDetail | null> {
  const asset = (await queryStrict<Asset>("SELECT * FROM asset WHERE id=$1 AND type='prompt_template' AND subtype=$2", [assetId,SUBTYPE]))[0];
  if (!asset) return null;
  const rows = await queryStrict<{version:number;content:unknown}>(`SELECT version,content FROM asset_version WHERE asset_id=$1 AND content->>'format'=$2 ${version === undefined ? "" : "AND version=$3"} ORDER BY version DESC`, version === undefined ? [assetId,FORMAT] : [assetId,FORMAT,version]);
  const pref = await preferences(userId);
  for (const row of rows) { const value = snapshot(row.content); if (value && canRead(asset,value,userId)) return detail(asset,row.version,value,userId,pref); }
  return null;
}
export async function findCreativeStyleBySlug(slug: string, ownerId: string | null): Promise<CreativeStyleDetail | null> {
  const asset = (await queryStrict<{id:string}>("SELECT id::text FROM asset WHERE type='prompt_template' AND subtype=$1 AND slug=$2 AND creator_user_id IS NOT DISTINCT FROM $3",[SUBTYPE,slug,ownerId]))[0];
  return asset ? readCreativeStyle(asset.id,undefined,ownerId) : null;
}

/** The catalog first chooses the newest readable fixed version, then filters and pages it.
 * Queries remain single-table; author drafts cannot replace a published version's facets. */
async function directory(input: CreativeStyleListInput, paged: boolean) {
  const pref = await preferences(input.userId);
  const assetParams: unknown[] = [SUBTYPE,input.userId];
  const assetWhere = ["type='prompt_template'", "subtype=$1", "((visibility='public' AND review_status='approved') OR ($2::text IS NOT NULL AND creator_user_id=$2))"];
  if (input.scope === "mine") assetWhere.push("creator_user_id=$2");
  const selectedIds = input.scope === "favorites" ? Object.keys(pref.favorites ?? {}) : input.scope === "recent" ? Object.keys(pref.recentApplied ?? {}).sort((a,b) => (pref.recentApplied![b]!.usedAt).localeCompare(pref.recentApplied![a]!.usedAt)) : null;
  if (selectedIds) { if (!selectedIds.length) return { assets: [] as Asset[], rows: [] as {asset_id:string;version:number;content:unknown}[], pref }; assetParams.push(selectedIds); assetWhere.push(`id=ANY($${assetParams.length}::bigint[])`); }
  const assets = await queryStrict<Asset>(`SELECT id::text,version,creator_user_id,creator_name,source,visibility,review_status,cover_key FROM asset WHERE ${assetWhere.join(" AND ")}`,assetParams);
  if (!assets.length) return { assets, rows: [] as {asset_id:string;version:number;content:unknown}[], pref };
  const params: unknown[] = [assets.map(asset => asset.id),FORMAT,input.userId];
  let appliedVersion = "";
  if (input.scope === "recent") {
    params.push(JSON.stringify(Object.fromEntries(assets.map(asset=>[asset.id,pref.recentApplied?.[asset.id]?.version]))));
    appliedVersion = `AND version=(($${params.length}::jsonb)->>asset_id::text)::integer`;
  }
  const where: string[] = [];
  const add = (sql: (placeholder:string) => string, value:unknown) => { params.push(value); where.push(sql(`$${params.length}`)); };
  if (input.domain) add(p => `(content#>'{style,creationDomains}' ? ${p} OR content#>'{style,creationDomains}' ? 'general')`,input.domain);
  if (input.modality) add(p => `content#>'{style,outputModalities}' ? ${p}`,input.modality);
  if (input.dimension) add(p => `content#>'{style,styleDimensions}' ? ${p}`,input.dimension);
  if (input.category) add(p => `content#>'{style,themeIds}' ? ${p}`,input.category);
  if (input.family) add(p => `content#>'{style,visualFamilies}' ? ${p}`,input.family);
  if (input.q?.trim()) add(p => `(content#>>'{style,title}' ILIKE ${p} OR content#>>'{style,summary}' ILIKE ${p} OR (content#>'{style,tags}')::text ILIKE ${p})`,`%${input.q.trim()}%`);
  let order = "asset_id DESC";
  if (input.scope === "recent" && selectedIds) { params.push(selectedIds); order = `array_position($${params.length}::bigint[],asset_id),asset_id DESC`; }
  let pagination = "";
  if (paged) { params.push((input.limit ?? 40)+1,Number(input.cursor ?? "0")); pagination = ` LIMIT $${params.length-1} OFFSET $${params.length}`; }
  const rows = await queryStrict<{asset_id:string;version:number;content:unknown}>(`SELECT * FROM (
    SELECT DISTINCT ON(asset_id) asset_id,version,content FROM asset_version
    WHERE asset_id=ANY($1::bigint[]) AND content->>'format'=$2
      AND (($3::text IS NOT NULL AND content->>'ownerId'=$3) OR (content->>'visibility'='public' AND content->>'reviewStatus'='approved'))
      ${appliedVersion}
    ORDER BY asset_id,version DESC
  ) visible ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order}${pagination}`,params);
  return { assets,rows,pref };
}
export async function listCreativeStyles(input: CreativeStyleListInput): Promise<CreativeStylePage> {
  const { assets,rows,pref } = await directory(input,true), limit=input.limit ?? 40;
  const byId = new Map(assets.map(asset => [String(asset.id),asset]));
  const items: CreativeStyleSummary[] = [];
  for (const row of rows.slice(0,limit)) {
    const value = snapshot(row.content), asset=byId.get(String(row.asset_id));
    if (!value || !asset) continue;
    const { consumption: _consumption, genreRefs: _genres, ...summary } = detail(asset,row.version,value,input.userId,pref);
    items.push(summary);
  }
  return { items, nextCursor: rows.length>limit ? String(Number(input.cursor ?? "0")+limit) : null };
}
export async function listCreativeStyleFacets(input: Omit<CreativeStyleListInput,"cursor"|"limit">): Promise<CreativeStyleFacets> {
  const { rows } = await directory(input,false);
  const themes = new Set<string>(), families = new Set<string>(), dimensions = new Set<CreativeStyleDimension>();
  for (const row of rows) { const value=snapshot(row.content); if (!value) continue; value.style.themeIds.forEach(id=>themes.add(id)); value.style.visualFamilies.forEach(id=>families.add(id)); value.style.styleDimensions.forEach(id=>dimensions.add(id)); }
  return { themes:[...themes].sort(),visualFamilies:[...families].sort(),dimensions:[...dimensions].sort() };
}

export async function saveCreativeStyle(input: {
  ownerId: string | null; creatorName?: string; source?: Source; slug?: string;
  visibility?: Visibility; reviewStatus?: Review; assetId?: string; baseVersion?: number;
  style: CreativeStyleDefinition; changelog?: string;
}): Promise<CreativeStyleDetail> {
  const parsed = CreativeStyleDefinitionSchema.parse(input.style), style = { ...parsed,presentation:storedPresentation(parsed.presentation) };
  const db = await requirePool().connect();
  try {
    await db.query("BEGIN");
    let asset: Asset;
    const source = input.source ?? "user", visibility=input.visibility ?? "private", reviewStatus=input.reviewStatus ?? "pending";
    const metadata = [style.title,style.summary,style.tags,style.creationDomains,style.applicationScenes,style.outputModalities,style.styleDimensions,style.themeIds,style.visualFamilies,JSON.stringify(style.presentation)];
    if (input.assetId) {
      const current=(await db.query<Asset>("SELECT * FROM asset WHERE id=$1 AND type='prompt_template' AND subtype=$2 AND creator_user_id IS NOT DISTINCT FROM $3 FOR UPDATE",[input.assetId,SUBTYPE,input.ownerId])).rows[0];
      if (!current) throw new CreativeStyleError("NOT_FOUND","风格不存在或无权修改。");
      if (current.version !== input.baseVersion) throw new CreativeStyleError("VERSION_CONFLICT","风格已有新版本，请重新读取；本地编辑内容仍保留。");
      const prior=(await db.query<{content:unknown}>("SELECT content FROM asset_version WHERE asset_id=$1 AND version=$2",[current.id,current.version])).rows[0];
      await authorizeMedia(db,input.ownerId,style.presentation,snapshot(prior?.content)?.style.presentation);
      // The old public version remains available while its author prepares a private draft.
      const catalogVisibility=current.visibility === "public" && visibility === "private" ? current.visibility : visibility;
      const catalogReview=current.visibility === "public" && visibility === "private" ? current.review_status : reviewStatus;
      asset=(await db.query<Asset>(`UPDATE asset SET title=$2,summary=$3,tags=$4,creation_domains=$5,application_scenes=$6,output_modalities=$7,style_dimensions=$8,theme_ids=$9,visual_families=$10,presentation=$11::jsonb,version=version+1,visibility=$12,review_status=$13,updated_at=now() WHERE id=$1 RETURNING *`,[current.id,...metadata,catalogVisibility,catalogReview])).rows[0]!;
    } else {
      await authorizeMedia(db,input.ownerId,style.presentation);
      asset=(await db.query<Asset>(`INSERT INTO asset(type,subtype,slug,title,summary,tags,creation_domains,application_scenes,output_modalities,style_dimensions,theme_ids,visual_families,presentation,creator_user_id,creator_name,source,visibility,review_status)
        VALUES('prompt_template',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17) RETURNING *`,[SUBTYPE,input.slug ?? `creative-style-${randomUUID()}`,...metadata,input.ownerId,input.creatorName ?? null,source,visibility,reviewStatus])).rows[0]!;
    }
    const value: Snapshot = { format:FORMAT,style,ownerId:asset.creator_user_id,creatorName:asset.creator_name,source:asset.source,visibility,reviewStatus };
    await db.query("INSERT INTO asset_content(asset_id,path,content,updated_at) VALUES($1,'creative-style.json',$2,now()) ON CONFLICT(asset_id,path) DO UPDATE SET content=EXCLUDED.content,updated_at=now()",[asset.id,JSON.stringify(style)]);
    await db.query("INSERT INTO asset_version(asset_id,version,content,changelog,created_by) VALUES($1,$2,$3::jsonb,$4,$5)",[asset.id,asset.version,JSON.stringify(value),input.changelog ?? "创作风格版本",input.ownerId]);
    await db.query("COMMIT");
    return detail(asset,asset.version,value,input.ownerId,await preferences(input.ownerId));
  } catch (error) { await db.query("ROLLBACK").catch(()=>undefined); throw error; } finally { db.release(); }
}

/** One SQL mutation per resource keeps concurrent tabs from replacing each other's maps. */
async function mutatePreference(userId:string,assetId:string,section:"favorites"|"recentApplied",value:unknown|null) {
  const patch = value === null ? {} : { [section]:{[assetId]:value} };
  await queryStrict(`INSERT INTO user_preference(user_id,scope,value) VALUES($1,$2,$3::jsonb)
    ON CONFLICT(user_id,scope) DO UPDATE SET value=jsonb_set(user_preference.value,ARRAY[$4]::text[],
      CASE WHEN $5::jsonb IS NULL THEN COALESCE(user_preference.value->$4,'{}'::jsonb)-$6
      ELSE COALESCE(user_preference.value->$4,'{}'::jsonb)||jsonb_build_object($6::text,$5::jsonb) END,true),updated_at=now()`,
  [userId,SCOPE,JSON.stringify(patch),section,value === null ? null : JSON.stringify(value),assetId]);
}
export async function setCreativeStyleFavorite(userId:string,assetId:string,isFavorite:boolean):Promise<{isFavorite:boolean}> {
  if (isFavorite && !await readCreativeStyle(assetId,undefined,userId)) throw new CreativeStyleError("NOT_FOUND","风格不存在或无权访问。");
  await mutatePreference(userId,assetId,"favorites",isFavorite ? {savedAt:new Date().toISOString()} : null);
  return {isFavorite};
}
export async function recordCreativeStyleApplied(userId:string,assetId:string,version:number,creationDomain?:SkillCreationDomain):Promise<{lastUsed:string}> {
  if (!await readCreativeStyle(assetId,version,userId)) throw new CreativeStyleError("NOT_FOUND","风格版本不存在或无权访问。");
  const lastUsed=new Date().toISOString();
  await mutatePreference(userId,assetId,"recentApplied",{version,usedAt:lastUsed,...(creationDomain ? {creationDomain} : {})});
  return {lastUsed};
}
