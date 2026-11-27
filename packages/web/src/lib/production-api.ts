import type { ProductionVoiceSelection } from "./production-voice-templates-api";
import { fetchJson, ApiError } from "./api";
import { API_ORIGIN } from "./api-origin";
import { readAuth } from "./auth-storage";
import type { AgentImageJobView } from "@skoob/core";
export type { AgentImageJobView } from "@skoob/core";

export type ProductionForm = "short_drama" | "motion_comic";

export type ProductionAgentMedia = {
  id: number | null;
  agentUid: string;
  mediaType: string;
  url: string | null;
  voiceRef: string | null;
  view: string;
  purpose: string;
  source: string;
  fileName: string;
  contentType: string;
  byteSize: number | null;
  isPrimary: boolean;
  isOriginal: boolean;
};
export type ProductionAgentMediaLibrary = {
  agentUid: string;
  name: string;
  primaryMediaId: number | null;
  defaultVoice?: ProductionVoiceSelection & { recordingUrl?: string | null };
  media: ProductionAgentMedia[];
};

export const uploadAgentProductionMedia = (uid: string, file: File, metadata: { view: string; purpose: string }) => {
  const body = new FormData();
  body.append("file", file);
  body.append("view", metadata.view);
  body.append("purpose", metadata.purpose);
  body.append("source", "production-upload");
  return fetchJson<{ media: ProductionAgentMedia }>(`/agents/${encodeURIComponent(uid)}/media`, { method: "POST", body });
};

const agentImageAttemptKey = (uid: string) => `skoob:agent-image-attempt:${API_ORIGIN}:${readAuth()?.userId??"anonymous"}:${uid}`;
/** An interrupted HTTP response retries its original attempt instead of generating again. */
export async function generateAgentProductionMedia(uid: string, input: { prompt: string; view: string; purpose: string }) {
  const signature = JSON.stringify(input),key = agentImageAttemptKey(uid);
  let clientRequestId: string = crypto.randomUUID();
  try { const pending = JSON.parse(localStorage.getItem(key)??"null") as {signature?:string;clientRequestId?:string}|null;
    if (pending?.signature===signature && pending.clientRequestId) clientRequestId=pending.clientRequestId;
    localStorage.setItem(key,JSON.stringify({signature,clientRequestId}));
  } catch { /* A known server task remains queryable if browser storage is unavailable. */ }
  try {
    const result = await fetchJson<{job:AgentImageJobView;prompt:string}>(`/agents/${encodeURIComponent(uid)}/media/generate`,{method:"POST",body:JSON.stringify({...input,clientRequestId})});
    try { localStorage.removeItem(key); } catch { /* Server acknowledgement is authoritative. */ }
    return result;
  } catch(error) {
    if (error instanceof ApiError && error.status>=400 && error.status<500 && error.status!==429) {
      try { localStorage.removeItem(key); } catch { /* The user may correct the rejected input. */ }
    }
    throw error;
  }
}
const agentImageJobsPath = (uid:string)=>`/agents/${encodeURIComponent(uid)}/media/image-jobs`;
export const listAgentProductionImageJobs=(uid:string,cursor?:string,signal?:AbortSignal)=>fetchJson<{jobs:AgentImageJobView[];nextCursor:string|null}>(`${agentImageJobsPath(uid)}${cursor?`?cursor=${encodeURIComponent(cursor)}`:""}`,{signal});
export const getAgentProductionImageJob=(uid:string,id:string,signal?:AbortSignal)=>fetchJson<{job:AgentImageJobView}>(`${agentImageJobsPath(uid)}/${encodeURIComponent(id)}`,{signal});
export const cancelAgentProductionImageJob=(uid:string,id:string)=>fetchJson<{job:AgentImageJobView}>(`${agentImageJobsPath(uid)}/${encodeURIComponent(id)}/cancel`,{method:"POST",body:"{}"});

export const AGENT_MEDIA_CHANGED = "skoob:agent-media-changed";

export async function setAgentProductionPrimaryMedia(uid: string, mediaId: number) {
  const result = await fetchJson<{ ok: true; primaryMediaId: number; media: ProductionAgentMedia | null }>(
    `/agents/${encodeURIComponent(uid)}/media/${mediaId}/primary`, { method: "PUT" });
  window.dispatchEvent(new CustomEvent(AGENT_MEDIA_CHANGED, { detail: uid }));
  return result;
}

export async function updateAgentProductionMedia(uid: string, mediaId: number, patch: { view?: string; purpose?: string }) {
  const result = await fetchJson<{ media: ProductionAgentMedia }>(
    `/agents/${encodeURIComponent(uid)}/media/${mediaId}`,
    { method: "PATCH", body: JSON.stringify(patch) },
  );
  window.dispatchEvent(new CustomEvent(AGENT_MEDIA_CHANGED, { detail: uid }));
  return result;
}

export async function deleteAgentProductionMedia(uid: string, mediaId: number) {
  const result = await fetchJson<{ ok: true; deletedId: number; primaryMediaId: number | null }>(
    `/agents/${encodeURIComponent(uid)}/media/${mediaId}`,
    { method: "DELETE" },
  );
  window.dispatchEvent(new CustomEvent(AGENT_MEDIA_CHANGED, { detail: uid }));
  return result;
}

export type AdoptAgentLibraryMediaInput =
  | { sourceKind: "production_media"; projectId: string; mediaId: number; view?: string; purpose?: string; setPrimary?: boolean; replaceMediaId?: number }
  | { sourceKind: "agent_media"; sourceAgentUid: string; mediaId: number; view?: string; purpose?: string; setPrimary?: boolean; replaceMediaId?: number };

export async function adoptAgentProductionMediaFromLibrary(uid: string, input: AdoptAgentLibraryMediaInput) {
  const result = await fetchJson<{ media: ProductionAgentMedia; primaryMediaId: number | null }>(
    `/agents/${encodeURIComponent(uid)}/media/from-library`,
    { method: "POST", body: JSON.stringify(input) },
  );
  window.dispatchEvent(new CustomEvent(AGENT_MEDIA_CHANGED, { detail: uid }));
  return result;
}

export async function setAgentDefaultVoice(uid: string, voice?: ProductionVoiceSelection) {
  const result = await fetchJson<{ defaultVoice: ProductionVoiceSelection | null }>(
    `/agents/${encodeURIComponent(uid)}/media/default-voice`,
    { method: "PUT", body: JSON.stringify(voice ? { assetId: voice.assetId, version: voice.version } : null) });
  window.dispatchEvent(new CustomEvent(AGENT_MEDIA_CHANGED, { detail: uid }));
  return result;
}

export const recoverAgentProductionMedia=(uid:string,recoveryId:string)=>fetchJson<{media:ProductionAgentMedia}>(`/agents/${encodeURIComponent(uid)}/media/recover`,{method:"POST",body:JSON.stringify({recoveryId})});

/** Media URLs are short-lived read projections. Keep them in component state only. */
export const getAgentProductionMedia = (uid: string, signal?: AbortSignal) =>
  fetchJson<ProductionAgentMediaLibrary>(`/agents/${encodeURIComponent(uid)}/media`, { signal });
