import { ensureLegacyAgentCoverMedia, listAgentMedia, readAgentMediaOwner, type AgentMediaRecord } from "../db/agent-media-store.js";
import { readProductionVoiceTemplate } from "../db/production-voice-templates.js";
import type { ProductionVoiceTemplateDetail } from "../production/voice-templates.js";
import { coverUrl } from "../db/cover-store.js";

export interface AgentMediaView {
  readonly id: number | null;
  readonly agentUid: string;
  readonly mediaType: string;
  readonly url: string | null;
  readonly voiceRef: string | null;
  readonly view: string;
  readonly purpose: string;
  readonly source: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly byteSize: number | null;
  readonly isPrimary: boolean;
  /** A legacy cover may be a thumbnail; it is never described as an original. */
  readonly isOriginal: boolean;
}

export interface AgentMediaLibrary {
  readonly agentUid: string;
  readonly name: string;
  readonly primaryMediaId: number | null;
  readonly defaultVoice?: Pick<ProductionVoiceTemplateDetail, "assetId" | "version" | "title"> & { readonly recordingUrl?: string | null };
  readonly media: ReadonlyArray<AgentMediaView>;
}

function toView(uid: string, row: AgentMediaRecord, primaryKey: string): Promise<AgentMediaView> {
  return coverUrl(row.objectKey ?? "").then(url => ({
    id: row.id, agentUid: uid, mediaType: row.mediaType, url, voiceRef: row.voiceRef,
    view: row.view, purpose: row.purpose, source: row.source, fileName: row.fileName,
    contentType: row.contentType, byteSize: row.byteSize,
    isPrimary: Boolean(row.objectKey && row.objectKey === primaryKey),
    isOriginal: Boolean(row.objectKey && row.source !== "legacy-cover"),
  }));
}

/**
 * Shared Agent-media projection for HTTP, knowledge tools, and production callers.
 * Callers must apply the same Agent access policy as they do for the Agent record.
 * URLs are signed at read time and never stored with Agent or graph facts.
 */
export async function readAgentMediaLibrary(uid: string, viewerId?: string | null): Promise<AgentMediaLibrary | null> {
  const owner = await readAgentMediaOwner(uid);
  if (!owner) return null;
  // Reconcile the historical single-cover pointer into a numeric library ref on first read.
  // The object key and bytes remain untouched; legacy isOriginal stays false.
  if (owner.coverKey) await ensureLegacyAgentCoverMedia(uid, owner.coverKey);
  const [records, template] = await Promise.all([
    listAgentMedia(uid),
    viewerId !== undefined && owner.defaultVoice
      ? readProductionVoiceTemplate(owner.defaultVoice.assetId, owner.defaultVoice.version, viewerId)
      : null,
  ]);
  const media = await Promise.all(records.map(row => toView(uid, row, owner.coverKey)));
  const selected = records.find(row => row.objectKey && row.objectKey === owner.coverKey);
  if (owner.coverKey && !selected) {
    media.unshift({
      id: null, agentUid: uid, mediaType: "image", url: await coverUrl(owner.coverKey), voiceRef: null,
      view: "", purpose: "primary", source: "legacy-cover", fileName: "", contentType: "",
      byteSize: null, isPrimary: true, isOriginal: false,
    });
  }
  return { agentUid: uid, name: owner.name, primaryMediaId: selected?.id ?? null,
    ...(template ? { defaultVoice: { assetId: template.assetId, version: template.version, title: template.title,
      recordingUrl: await coverUrl(template.recordings[0]?.objectKey ?? "") } } : {}), media };
}
