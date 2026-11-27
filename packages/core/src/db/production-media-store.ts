import { queryStrict } from "./pool.js";

import { normalizeProductionMediaMetadata, type ProductionMediaKind, type ProductionMediaMetadata } from "../production/media-contracts.js";
export type { ProductionMediaKind, ProductionMediaMetadata } from "../production/media-contracts.js";

export interface ProductionMediaRecord {
  readonly id: number;
  readonly ownerId: string;
  readonly projectId: string;
  readonly kind: ProductionMediaKind;
  readonly mediaType: string;
  readonly objectKey: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly byteSize: number;
  readonly prompt: string;
  readonly view: string;
  readonly purpose: string;
  readonly source: string;
  readonly metadata: ProductionMediaMetadata;
  readonly createdAt: string;
}
interface ProductionMediaRow {
  id: string; owner_user_id: string; project_id: string; kind: ProductionMediaKind;
  media_type: string; object_key: string; file_name: string; content_type: string;
  byte_size: string; prompt: string; view: string; purpose: string; source: string;
  metadata: ProductionMediaMetadata | null; created_at: Date | string;
}

const COLUMNS = `id::text, owner_user_id, project_id::text, kind, media_type, object_key,
  file_name, content_type, byte_size::text, prompt, view, purpose, source, metadata, created_at`;
const record = (row: ProductionMediaRow): ProductionMediaRecord => ({
  id: Number(row.id), ownerId: row.owner_user_id, projectId: row.project_id, kind: row.kind,
  mediaType: row.media_type, objectKey: row.object_key, fileName: row.file_name,
  contentType: row.content_type, byteSize: Number(row.byte_size), prompt: row.prompt,
  view: row.view, purpose: row.purpose, source: row.source,
  metadata: productionMediaMetadata(row.metadata),
  createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
});

/** Deliberately select known execution parameters, not arbitrary client metadata. */
export function productionMediaMetadata(value?: ProductionMediaMetadata | null): ProductionMediaMetadata {
  return normalizeProductionMediaMetadata(value);
}

export async function updateProductionMediaMetadata(ownerId: string, projectId: string, id: number, metadata: ProductionMediaMetadata): Promise<ProductionMediaRecord | null> {
  const rows = await queryStrict<ProductionMediaRow>(`UPDATE production_media SET metadata=metadata || $4::jsonb WHERE owner_user_id=$1 AND project_id=$2 AND id=$3 RETURNING ${COLUMNS}`,
    [ownerId,projectId,id,JSON.stringify(productionMediaMetadata(metadata))]);
  return rows[0] ? record(rows[0]) : null;
}

export async function createProductionMedia(input: {
  readonly ownerId: string; readonly projectId: string; readonly kind: ProductionMediaKind;
  readonly mediaType: string; readonly objectKey: string; readonly byteSize: number;
  readonly fileName?: string; readonly contentType?: string; readonly prompt?: string;
  readonly view?: string; readonly purpose?: string; readonly source?: string;
  readonly metadata?: ProductionMediaMetadata;
  readonly createdAt?: string;
}): Promise<ProductionMediaRecord> {
  const rows = await queryStrict<ProductionMediaRow>(`INSERT INTO production_media
    (owner_user_id,project_id,kind,media_type,object_key,file_name,content_type,byte_size,prompt,view,purpose,source,metadata,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,COALESCE($14::timestamptz,now()))
    ON CONFLICT (owner_user_id,project_id,object_key) DO UPDATE SET object_key=EXCLUDED.object_key
    RETURNING ${COLUMNS}`,
  [input.ownerId, input.projectId, input.kind, input.mediaType, input.objectKey, input.fileName ?? "",
    input.contentType ?? "", input.byteSize, input.prompt ?? "", input.view ?? "", input.purpose ?? "",
    input.source ?? "upload", JSON.stringify(productionMediaMetadata(input.metadata)), input.createdAt ?? null]);
  if (!rows[0]) throw new Error("PRODUCTION_MEDIA_INSERT_FAILED");
  return record(rows[0]);
}

export async function listProductionMedia(input: {
  readonly ownerId: string; readonly projectId: string; readonly kind?: ProductionMediaKind;
  readonly before?: string | null; readonly limit: number;
}): Promise<ReadonlyArray<ProductionMediaRecord>> {
  const rows = await queryStrict<ProductionMediaRow>(`SELECT ${COLUMNS} FROM production_media
    WHERE owner_user_id=$1 AND project_id=$2 AND ($3::text IS NULL OR kind=$3)
      AND ($4::bigint IS NULL OR id<$4::bigint) ORDER BY id DESC LIMIT $5`,
  [input.ownerId, input.projectId, input.kind ?? null, input.before ?? null, input.limit]);
  return rows.map(record);
}

/** Read a user's existing project media across their projects without changing its owner/project refs. */
export async function listOwnedProductionMedia(input: {
  readonly ownerId: string;
  readonly kind?: ProductionMediaKind;
  readonly mediaType?: "image" | "video" | "audio";
  readonly query?: string;
  readonly before?: string | null;
  readonly limit: number;
  readonly favorites?: boolean;
  readonly trashed?: boolean;
  readonly collectionId?: string;
}): Promise<ReadonlyArray<ProductionMediaRecord>> {
  const term = input.query?.trim();
  const rows = await queryStrict<ProductionMediaRow>(`SELECT ${COLUMNS} FROM production_media
    WHERE owner_user_id=$1
      AND ($2::text IS NULL OR kind=$2)
      AND ($3::text IS NULL OR media_type=$3)
      AND ($4::text IS NULL OR file_name ILIKE $4 OR prompt ILIKE $4 OR purpose ILIKE $4 OR view ILIKE $4)
      AND ($5::bigint IS NULL OR id<$5::bigint)
      AND (CASE WHEN $7::boolean THEN library_trashed_at IS NOT NULL ELSE library_trashed_at IS NULL END)
      AND (NOT $8::boolean OR library_favorite)
      AND ($9::bigint IS NULL OR library_collection_ids @> ARRAY[$9::bigint])
    ORDER BY id DESC LIMIT $6`,
  [input.ownerId, input.kind ?? null, input.mediaType ?? null, term ? `%${term}%` : null, input.before ?? null, input.limit,input.trashed ?? false,input.favorites ?? false,input.collectionId ?? null]);
  return rows.map(record);
}

/** A project ref must resolve inside both its project and owner scope. */
export async function readProductionMedia(ownerId: string, projectId: string, id: string | number, options?: { includeTrashed?: boolean }): Promise<ProductionMediaRecord | null> {
  const activeOnly = options?.includeTrashed === false ? " AND library_trashed_at IS NULL" : "";
  const rows = await queryStrict<ProductionMediaRow>(`SELECT ${COLUMNS} FROM production_media
    WHERE owner_user_id=$1 AND project_id=$2 AND id=$3${activeOnly}`, [ownerId, projectId, id]);
  return rows[0] ? record(rows[0]) : null;
}

/** Read the exact saved refs, independent of which gallery page is currently shown. */
export async function listProductionMediaByIds(ownerId: string, projectId: string, ids: ReadonlyArray<string>, kind?: ProductionMediaKind): Promise<ReadonlyArray<ProductionMediaRecord>> {
  const rows = await queryStrict<ProductionMediaRow>(`SELECT ${COLUMNS} FROM production_media
    WHERE owner_user_id=$1 AND project_id=$2 AND id=ANY($3::bigint[])
      AND ($4::text IS NULL OR kind=$4) ORDER BY id DESC`, [ownerId, projectId, [...ids], kind ?? null]);
  return rows.map(record);
}

/** Resolve exact owner/project/media refs with one owner-scoped read. */
export async function listProductionMediaByProjectIdsAndIds(ownerId: string, refs: ReadonlyArray<{ readonly projectId: string; readonly mediaId: string }>): Promise<ReadonlyArray<ProductionMediaRecord>> {
  if (!ownerId.trim() || !refs.length) return [];
  const rows = await queryStrict<ProductionMediaRow>(`SELECT ${COLUMNS} FROM production_media
    WHERE owner_user_id=$1 AND (project_id,id) IN (
      SELECT requested.project_id,requested.media_id
      FROM unnest($2::bigint[],$3::bigint[]) AS requested(project_id,media_id))
    ORDER BY project_id,id DESC`, [ownerId,refs.map(ref => ref.projectId),refs.map(ref => ref.mediaId)]);
  return rows.map(record);
}

/** Object identity is scoped exactly like the project gallery and never crosses projects. */
export async function readProductionMediaByObjectKey(ownerId: string, projectId: string, objectKey: string): Promise<ProductionMediaRecord | null> {
  const rows = await queryStrict<ProductionMediaRow>(`SELECT ${COLUMNS} FROM production_media
    WHERE owner_user_id=$1 AND project_id=$2 AND object_key=$3`, [ownerId, projectId, objectKey]);
  return rows[0] ? record(rows[0]) : null;
}

export async function listProductionMediaByObjectKeys(ownerId: string, projectId: string, objectKeys: ReadonlyArray<string>): Promise<ReadonlyArray<ProductionMediaRecord>> {
  const rows = await queryStrict<ProductionMediaRow>(`SELECT ${COLUMNS} FROM production_media
    WHERE owner_user_id=$1 AND project_id=$2 AND object_key=ANY($3::text[])`, [ownerId, projectId, [...objectKeys]]);
  return rows.map(record);
}
