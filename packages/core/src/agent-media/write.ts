import { randomUUID } from "node:crypto";
import { registerAgentMediaOriginal, readAgentMediaOwner, readAgentMediaByObjectKey, setAgentMediaPrimary, type AgentMediaRecord } from "../db/agent-media-store.js";
import { deleteObjectsStrict, isSourceStoreEnabled, putSourceObject, readSourceObjectBytes, readSourceObjectText } from "../db/source-store.js";

export interface SaveAgentMediaOriginalInput {
  readonly agentUid: string;
  readonly body: Uint8Array;
  readonly contentType: string;
  readonly mediaType: string;
  readonly source: string;
  readonly view?: string;
  readonly purpose?: string;
  readonly fileName?: string;
  readonly createdByUserId?: string | null;
  readonly selectAsPrimary?: boolean;
  readonly defaultCover?: boolean;
  /** The durable gallery task freezes this identity before the provider request. */
  readonly recoveryId?: string;
}

interface AgentMediaReceipt {
  readonly version: 1; readonly recoveryId: string; readonly agentUid: string; readonly agentId: number;
  readonly objectKey: string; readonly contentType: string; readonly mediaType: string; readonly source: string;
  readonly view: string; readonly purpose: string; readonly fileName: string; readonly byteSize: number;
  readonly createdByUserId: string | null;
  readonly defaultCover?: boolean;
}
const originalKey = (agentId: number, recoveryId: string) => `agents/${agentId}/media/${recoveryId}`;
const receiptKey = (agentId: number, recoveryId: string) => `agents/${agentId}/media-recovery/${recoveryId}.json`;
const recoveryIdentity = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export class AgentMediaIndexError extends Error {
  readonly originalSaved = true;
  constructor(readonly objectKey: string, cause: unknown, readonly recoveryId: string) {
    super("AGENT_MEDIA_INDEX_FAILED", { cause });
  }
}
async function registerReceipt(receipt: AgentMediaReceipt): Promise<AgentMediaRecord> {
  const existing = await readAgentMediaByObjectKey(receipt.agentUid, receipt.objectKey);
  if (existing) return existing;
  try {
    const media = await registerAgentMediaOriginal({ ...receipt });
    await deleteObjectsStrict([receiptKey(receipt.agentId, receipt.recoveryId)]).catch(() => undefined);
    return media;
  } catch (cause) { throw new AgentMediaIndexError(receipt.objectKey, cause, receipt.recoveryId); }
}

/** Save exact source bytes and index them under the existing Agent identity. */
export async function saveAgentMediaOriginal(input: SaveAgentMediaOriginalInput): Promise<{ readonly objectKey: string; readonly media: AgentMediaRecord }> {
  const owner = await readAgentMediaOwner(input.agentUid);
  if (!owner) throw new Error("AGENT_NOT_FOUND");
  if (!isSourceStoreEnabled()) throw new Error("AGENT_MEDIA_STORAGE_UNAVAILABLE");

  const recoveryId = input.recoveryId ?? randomUUID();
  if (!recoveryIdentity.test(recoveryId)) throw new Error("AGENT_MEDIA_RECOVERY_NOT_FOUND");
  const objectKey = originalKey(owner.id, recoveryId);
  const existing = await readAgentMediaByObjectKey(owner.uid, objectKey);
  if (existing) return { objectKey, media: existing };
  const receipt: AgentMediaReceipt = { version: 1, recoveryId, agentUid: owner.uid, agentId: owner.id, objectKey,
    contentType: input.contentType || "application/octet-stream", mediaType: input.mediaType, source: input.source,
    view: input.view ?? "", purpose: input.purpose ?? "", fileName: input.fileName ?? "", byteSize: input.body.byteLength,
    createdByUserId: input.createdByUserId ?? null,
    ...(input.defaultCover ? { defaultCover: true } : {}) };
  await putSourceObject(receiptKey(owner.id, recoveryId), JSON.stringify(receipt), "application/json");
  await putSourceObject(objectKey, input.body, receipt.contentType);
  const media = await registerReceipt(receipt);
  // If primary selection fails, keep the successfully indexed source in the gallery.
  if (input.selectAsPrimary) await setAgentMediaPrimary(owner.uid, media.id);
  return { objectKey, media };
}

/** Recover only the already stored bytes/index. No generator is involved. */
export async function recoverAgentMediaOriginal(agentUid: string, recoveryId: string): Promise<AgentMediaRecord> {
  const owner = await readAgentMediaOwner(agentUid);
  if (!owner) throw new Error("AGENT_NOT_FOUND");
  if (!recoveryIdentity.test(recoveryId)) throw new Error("AGENT_MEDIA_RECOVERY_NOT_FOUND");
  const objectKey = originalKey(owner.id, recoveryId);
  const existing = await readAgentMediaByObjectKey(agentUid, objectKey);
  if (existing) return existing;
  if (!isSourceStoreEnabled()) throw new Error("AGENT_MEDIA_STORAGE_UNAVAILABLE");
  const raw = await readSourceObjectText(receiptKey(owner.id, recoveryId));
  let receipt: AgentMediaReceipt | null = null;
  try { receipt = raw ? JSON.parse(raw) as AgentMediaReceipt : null; } catch { /* Original identity remains available for later recovery. */ }
  if (!receipt || receipt.version !== 1 || receipt.agentUid !== agentUid || receipt.agentId !== owner.id
    || receipt.recoveryId !== recoveryId || receipt.objectKey !== objectKey
    || !Number.isSafeInteger(receipt.byteSize) || receipt.byteSize < 0
    || [receipt.contentType, receipt.mediaType, receipt.source, receipt.view, receipt.purpose, receipt.fileName].some(value => typeof value !== "string")) {
    const concurrent = await readAgentMediaByObjectKey(agentUid, objectKey);
    if (concurrent) return concurrent;
    throw new Error("AGENT_MEDIA_RECOVERY_NOT_FOUND");
  }
  const bytes = await readSourceObjectBytes(objectKey);
  if (bytes === null || bytes.byteLength !== receipt.byteSize) throw new Error("AGENT_MEDIA_ORIGINAL_NOT_FOUND");
  return registerReceipt(receipt);
}
