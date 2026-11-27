import type { ProductionVoiceTemplateRef } from "../production/voice-templates.js";
import type { PoolClient } from "pg";
import { queryStrict, requirePool } from "./pool.js";
import { invalidateProfileReads } from "../agents/profile-read-cache.js";

export interface AgentMediaRecord {
  readonly id: number;
  readonly agentId: number;
  readonly mediaType: string;
  readonly objectKey: string | null;
  readonly voiceRef: string | null;
  readonly view: string;
  readonly purpose: string;
  readonly source: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly byteSize: number | null;
  readonly createdByUserId: string | null;
  readonly createdAt: string;
}

export interface AgentMediaOwner {
  readonly id: number;
  readonly uid: string;
  readonly name: string;
  readonly ownerUserId: string | null;
  readonly origin: string;
  readonly coverKey: string;
  readonly defaultVoice?: ProductionVoiceTemplateRef;
}

interface LockedAgentRow {
  id: string;
  uid: string;
  name: string;
  owner_user_id: string | null;
  origin: string;
  cover_key: string | null;
}

interface AgentMediaRow {
  id: string;
  agent_id: string;
  media_type: string;
  object_key: string | null;
  voice_ref: string | null;
  view: string;
  purpose: string;
  source: string;
  file_name: string;
  content_type: string;
  byte_size: string | null;
  created_by_user_id: string | null;
  created_at: Date | string;
}

const toRecord = (row: AgentMediaRow): AgentMediaRecord => ({
  id: Number(row.id), agentId: Number(row.agent_id), mediaType: row.media_type,
  objectKey: row.object_key, voiceRef: row.voice_ref, view: row.view,
  purpose: row.purpose, source: row.source, fileName: row.file_name,
  contentType: row.content_type, byteSize: row.byte_size === null ? null : Number(row.byte_size),
  createdByUserId: row.created_by_user_id,
  createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
});

/** Resolve the stable Agent UID to its numeric PG key without joining records. */
export async function readAgentMediaOwner(uid: string): Promise<AgentMediaOwner | null> {
  const rows = await queryStrict<{ id: string; uid: string; name: string; owner_user_id: string | null; origin: string; cover_key: string | null; default_voice: ProductionVoiceTemplateRef | null }>(
    "SELECT id::text, uid, name, owner_user_id, origin, cover_key, profile_extra->'productionDefaultVoice' AS default_voice FROM agent WHERE uid=$1 LIMIT 1", [uid]);
  const row = rows[0];
  return row ? { id: Number(row.id), uid: row.uid, name: row.name, ownerUserId: row.owner_user_id, origin: row.origin, coverKey: row.cover_key ?? "",
    ...(row.default_voice ? { defaultVoice: row.default_voice } : {}) } : null;
}

/** Agent and media are read independently; media rows only use the numeric Agent key. */
export async function listAgentMedia(uid: string): Promise<ReadonlyArray<AgentMediaRecord>> {
  const agent = await readAgentMediaOwner(uid);
  if (!agent) return [];
  const rows = await queryStrict<AgentMediaRow>(
    `SELECT id::text, agent_id::text, media_type, object_key, voice_ref, view, purpose,
            source, file_name, content_type, byte_size::text, created_by_user_id, created_at
       FROM agent_media WHERE agent_id=$1 ORDER BY created_at, id`, [agent.id]);
  return rows.map(toRecord);
}

/** Cover fallback for a page of already authorized Agents. */
export async function listFirstAgentImageKeys(uids: readonly string[]): Promise<Map<string, string>> {
  if (!uids.length) return new Map();
  const agents = await queryStrict<{ id: string; uid: string }>(
    "SELECT id::text, uid FROM agent WHERE uid=ANY($1::text[])", [uids]);
  if (!agents.length) return new Map();
  const images = await queryStrict<{ agent_id: string; object_key: string }>(
    `SELECT DISTINCT ON (agent_id) agent_id::text, object_key FROM agent_media
      WHERE agent_id=ANY($1::bigint[]) AND media_type='image' AND NULLIF(object_key,'') IS NOT NULL AND source<>'legacy-cover'
      ORDER BY agent_id, created_at, id`, [agents.map(agent => agent.id)]);
  const keys = new Map(images.map(image => [image.agent_id, image.object_key]));
  return new Map(agents.flatMap(agent => {
    const key = keys.get(agent.id);
    return key ? [[agent.uid, key]] : [];
  }));
}

/** Read one exact gallery original without borrowing another Agent's media ID. */
export async function readAgentMediaByObjectKey(uid: string, objectKey: string): Promise<AgentMediaRecord | null> {
  const agent = await readAgentMediaOwner(uid);
  if (!agent) return null;
  const rows = await queryStrict<AgentMediaRow>(`SELECT id::text, agent_id::text, media_type, object_key, voice_ref, view, purpose,
    source, file_name, content_type, byte_size::text, created_by_user_id, created_at
    FROM agent_media WHERE agent_id=$1 AND object_key=$2 ORDER BY id LIMIT 1`, [agent.id, objectKey]);
  return rows[0] ? toRecord(rows[0]) : null;
}

/** One stored original has one gallery identity, including simultaneous recovery requests. */
export async function registerAgentMediaOriginal(input: {
  readonly agentUid: string; readonly objectKey: string; readonly mediaType: string;
  readonly view?: string; readonly purpose?: string; readonly source?: string;
  readonly fileName?: string; readonly contentType?: string; readonly byteSize?: number | null;
  readonly createdByUserId?: string | null;
  readonly defaultCover?: boolean;
}): Promise<AgentMediaRecord> {
  const {owner,result} = await withLockedAgent(input.agentUid,async(client,current)=>{
    const existing = await client.query<AgentMediaRow>(`SELECT id::text, agent_id::text, media_type, object_key, voice_ref, view, purpose,
      source, file_name, content_type, byte_size::text, created_by_user_id, created_at
      FROM agent_media WHERE agent_id=$1 AND object_key=$2 ORDER BY id LIMIT 1`,[current.id,input.objectKey]);
    if (existing.rows[0]) return toRecord(existing.rows[0]);
    const setDefault = input.defaultCover && !current.coverKey && input.mediaType === "image"
      && !(await client.query("SELECT 1 FROM agent_media WHERE agent_id=$1 AND media_type='image' LIMIT 1", [current.id])).rows.length;
    const inserted = await client.query<AgentMediaRow>(`INSERT INTO agent_media
      (agent_id, media_type, object_key, voice_ref, view, purpose, source, file_name, content_type, byte_size, created_by_user_id)
      VALUES ($1,$2,$3,NULL,$4,$5,$6,$7,$8,$9,$10)
      RETURNING id::text, agent_id::text, media_type, object_key, voice_ref, view, purpose,
      source, file_name, content_type, byte_size::text, created_by_user_id, created_at`,
      [current.id,input.mediaType,input.objectKey,input.view??"",input.purpose??"",input.source??"upload",
        input.fileName??"",input.contentType??"",input.byteSize??null,input.createdByUserId??null]);
    if (!inserted.rows[0]) throw new Error("AGENT_MEDIA_INSERT_FAILED");
    if (setDefault) {
      await client.query(`UPDATE agent SET cover_key=$2, updated_at=now() WHERE id=$1`, [current.id, input.objectKey]);
    }
    return toRecord(inserted.rows[0]);
  });
  invalidateAgentReads(owner);
  return result;
}

export async function createAgentMedia(input: {
  readonly agentUid: string;
  readonly mediaType: string;
  readonly objectKey?: string | null;
  readonly voiceRef?: string | null;
  readonly view?: string;
  readonly purpose?: string;
  readonly source?: string;
  readonly fileName?: string;
  readonly contentType?: string;
  readonly byteSize?: number | null;
  readonly createdByUserId?: string | null;
}): Promise<AgentMediaRecord> {
  const agent = await readAgentMediaOwner(input.agentUid);
  if (!agent) throw new Error("AGENT_NOT_FOUND");
  if ((input.objectKey ?? null) === (input.voiceRef ?? null)) throw new Error("AGENT_MEDIA_REFERENCE_INVALID");
  const rows = await queryStrict<AgentMediaRow>(
    `INSERT INTO agent_media
       (agent_id, media_type, object_key, voice_ref, view, purpose, source, file_name, content_type, byte_size, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING id::text, agent_id::text, media_type, object_key, voice_ref, view, purpose,
               source, file_name, content_type, byte_size::text, created_by_user_id, created_at`,
    [agent.id, input.mediaType, input.objectKey ?? null, input.voiceRef ?? null, input.view ?? "", input.purpose ?? "",
      input.source ?? "upload", input.fileName ?? "", input.contentType ?? "", input.byteSize ?? null, input.createdByUserId ?? null]);
  if (!rows[0]) throw new Error("AGENT_MEDIA_INSERT_FAILED");
  return toRecord(rows[0]);
}

type AgentMediaTransactionClient = PoolClient;

function toOwner(row: LockedAgentRow): AgentMediaOwner {
  return { id: Number(row.id), uid: row.uid, name: row.name, ownerUserId: row.owner_user_id,
    origin: row.origin, coverKey: row.cover_key ?? "" };
}

function invalidateAgentReads(owner: AgentMediaOwner): void {
  invalidateProfileReads({ uid: owner.uid, bookId: owner.origin.startsWith("book:") ? owner.origin.slice(5) : undefined, projection: "pg" });
}

/** All primary-image mutations and legacy indexing serialize on the Agent row. */
async function withLockedAgent<T>(
  uid: string,
  run: (client: AgentMediaTransactionClient, owner: AgentMediaOwner) => Promise<T>,
): Promise<{ readonly owner: AgentMediaOwner; readonly result: T }> {
  const client = await requirePool().connect();
  try {
    await client.query("BEGIN");
    const owners = await client.query<LockedAgentRow>(
      `SELECT id::text, uid, name, owner_user_id, origin, cover_key FROM agent WHERE uid=$1 FOR UPDATE`, [uid]);
    if (!owners.rows[0]) throw new Error("AGENT_NOT_FOUND");
    const owner = toOwner(owners.rows[0]);
    const result = await run(client, owner);
    await client.query("COMMIT");
    return { owner, result };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Insert a legacy cover using the already-held Agent row lock and transaction. */
async function ensureLegacyAgentCoverMediaOnClient(
  client: AgentMediaTransactionClient,
  owner: AgentMediaOwner,
  objectKey: string,
): Promise<AgentMediaRecord | null> {
  const key = objectKey;
  if (!key) return null;
  const existing = await client.query<AgentMediaRow>(
      `SELECT id::text, agent_id::text, media_type, object_key, voice_ref, view, purpose,
              source, file_name, content_type, byte_size::text, created_by_user_id, created_at
         FROM agent_media WHERE agent_id=$1 AND object_key=$2 ORDER BY id LIMIT 1`, [owner.id, key]);
  if (existing.rows[0]) return toRecord(existing.rows[0]);
  const rows = await client.query<AgentMediaRow>(
      `INSERT INTO agent_media
         (agent_id, media_type, object_key, voice_ref, view, purpose, source, file_name, content_type, byte_size, created_by_user_id)
       VALUES ($1,'image',$2,NULL,'','legacy-primary','legacy-cover','','',NULL,NULL)
       RETURNING id::text, agent_id::text, media_type, object_key, voice_ref, view, purpose,
                 source, file_name, content_type, byte_size::text, created_by_user_id, created_at`, [owner.id, key]);
  if (!rows.rows[0]) throw new Error("AGENT_MEDIA_INSERT_FAILED");
  return toRecord(rows.rows[0]);
}

/** Keep an old cover reachable in the Agent gallery before replacing or clearing it. */
export async function ensureLegacyAgentCoverMedia(uid: string, objectKey?: string): Promise<AgentMediaRecord | null> {
  const { owner, result } = await withLockedAgent(uid, (client, current) =>
    ensureLegacyAgentCoverMediaOnClient(client, current, objectKey ?? current.coverKey));
  return result;
}

/** Selecting a primary image only changes agent.cover_key; project media refs stay independent. */
export async function setAgentMediaPrimary(uid: string, mediaId: number, options: { onlyIfMissing?: boolean } = {}): Promise<{ readonly owner: AgentMediaOwner; readonly media: AgentMediaRecord }> {
  const { owner, result: media } = await withLockedAgent(uid, async (client, current) => {
    const rows = await client.query<AgentMediaRow>(
      `SELECT id::text, agent_id::text, media_type, object_key, voice_ref, view, purpose,
              source, file_name, content_type, byte_size::text, created_by_user_id, created_at
         FROM agent_media WHERE id=$1 AND agent_id=$2`, [mediaId, current.id]);
    const selected = rows.rows[0] ? toRecord(rows.rows[0]) : null;
    if (!selected) throw new Error("AGENT_MEDIA_NOT_FOUND");
    if (selected.mediaType !== "image" || !selected.objectKey) throw new Error("AGENT_MEDIA_NOT_IMAGE");
    if (options.onlyIfMissing && current.coverKey) return selected;
    if (current.coverKey && current.coverKey !== selected.objectKey) {
      await ensureLegacyAgentCoverMediaOnClient(client, current, current.coverKey);
    }
    await client.query("UPDATE agent SET cover_key=$2, updated_at=now() WHERE id=$1", [current.id, selected.objectKey]);
    return selected;
  });
  invalidateAgentReads(owner);
  return { owner: { ...owner, coverKey: options.onlyIfMissing && owner.coverKey ? owner.coverKey : media.objectKey! }, media };
}

/** Clear the Agent primary while preserving and indexing its current source object. */
export async function clearAgentMediaPrimary(uid: string): Promise<void> {
  const { owner, result: changed } = await withLockedAgent(uid, async (client, current) => {
    if (!current.coverKey) return false;
    await ensureLegacyAgentCoverMediaOnClient(client, current, current.coverKey);
    await client.query("UPDATE agent SET cover_key=$2, updated_at=now() WHERE id=$1", [current.id, ""]);
    return true;
  });
  if (changed) invalidateAgentReads(owner);
}

/** Update editable metadata (view / purpose) on one media entry in the Agent's gallery. */
export async function updateAgentMediaMetadata(
  uid: string,
  mediaId: number,
  patch: { readonly view?: string; readonly purpose?: string },
): Promise<AgentMediaRecord> {
  const { owner, result } = await withLockedAgent(uid, async (client, current) => {
    const existing = await client.query<AgentMediaRow>(
      `SELECT id::text, agent_id::text, media_type, object_key, voice_ref, view, purpose,
              source, file_name, content_type, byte_size::text, created_by_user_id, created_at
         FROM agent_media WHERE id=$1 AND agent_id=$2`, [mediaId, current.id]);
    const row = existing.rows[0];
    if (!row) throw new Error("AGENT_MEDIA_NOT_FOUND");
    const nextView = patch.view !== undefined ? patch.view.trim() : row.view;
    const nextPurpose = patch.purpose !== undefined ? patch.purpose.trim() : row.purpose;
    const updated = await client.query<AgentMediaRow>(
      `UPDATE agent_media SET view=$3, purpose=$4 WHERE id=$1 AND agent_id=$2
       RETURNING id::text, agent_id::text, media_type, object_key, voice_ref, view, purpose,
                 source, file_name, content_type, byte_size::text, created_by_user_id, created_at`,
      [mediaId, current.id, nextView, nextPurpose]);
    if (!updated.rows[0]) throw new Error("AGENT_MEDIA_NOT_FOUND");
    return toRecord(updated.rows[0]);
  });
  invalidateAgentReads(owner);
  return result;
}

/** Remove one media entry from the Agent's gallery; keeps stored bytes intact for historical project snapshots. */
export async function deleteAgentMedia(uid: string, mediaId: number): Promise<{ readonly deleted: AgentMediaRecord; readonly nextCoverKey: string }> {
  const { owner, result } = await withLockedAgent(uid, async (client, current) => {
    const existing = await client.query<AgentMediaRow>(
      `DELETE FROM agent_media WHERE id=$1 AND agent_id=$2
       RETURNING id::text, agent_id::text, media_type, object_key, voice_ref, view, purpose,
                 source, file_name, content_type, byte_size::text, created_by_user_id, created_at`,
      [mediaId, current.id]);
    const deletedRow = existing.rows[0];
    if (!deletedRow) throw new Error("AGENT_MEDIA_NOT_FOUND");
    const deleted = toRecord(deletedRow);
    let nextCoverKey = current.coverKey;
    if (deleted.objectKey && current.coverKey === deleted.objectKey) {
      const replacement = await client.query<{ object_key: string }>(
        `SELECT object_key FROM agent_media
          WHERE agent_id=$1 AND media_type='image' AND NULLIF(object_key,'') IS NOT NULL
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [current.id]);
      nextCoverKey = replacement.rows[0]?.object_key ?? "";
      await client.query("UPDATE agent SET cover_key=$2, updated_at=now() WHERE id=$1", [current.id, nextCoverKey]);
    }
    return { deleted, nextCoverKey };
  });
  invalidateAgentReads(owner);
  return result;
}
