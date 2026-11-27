import type { ProductionVoiceTemplate, ProductionVoiceTemplateDetail, ProductionVoiceRecording } from "@skoob/core/production/voice-templates";
import type { SkillApplicationScene, SkillCreationDomain } from "../../../engine-contracts/src/skill-classification";
import { fetchJson } from "./api";
import { apiUrl, CREDENTIALS } from "./api-origin";
import { authHeaders } from "./auth-storage";

export type ProductionVoiceRecordingView = Omit<ProductionVoiceRecording, "objectKey"> & { url: string | null };
export type ProductionVoiceTemplateView = Omit<ProductionVoiceTemplateDetail, "recordings"> & { recordings: ProductionVoiceRecordingView[]; speakable?: boolean };
export type ProductionVoiceSelection = Pick<ProductionVoiceTemplateView, "assetId" | "version" | "title">;
export interface ProductionVoiceTemplateFilters {
  scope?: "public" | "mine" | "trash";
  search?: string;
  language?: string;
  creationDomain?: SkillCreationDomain;
  applicationScene?: SkillApplicationScene;
  cursor?: string;
  limit?: number;
}
export function listProductionVoiceTemplates(filters: ProductionVoiceTemplateFilters = {}, signal?: AbortSignal) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value !== undefined && value !== "") query.set(key, String(value));
  return fetchJson<{ items: ProductionVoiceTemplateView[]; nextCursor: string | null }>(`/production-voice-templates?${query}`, { signal, cache: "no-store" });
}
export function importProductionVoiceTemplate(form: FormData) {
  return fetchJson<{ template: ProductionVoiceTemplateView }>("/production-voice-templates/import", { method: "POST", body: form });
}
export async function playProductionVoice(voice: ProductionVoiceSelection, phrase: string, signal: AbortSignal) {
  const response = await fetch(apiUrl(`/api/v1/production-voice-templates/${encodeURIComponent(voice.assetId)}/speech`), {
    method: "POST", signal, credentials: CREDENTIALS,
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ version: voice.version, text: phrase }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.error?.message ?? `音色合成失败（${response.status}）`);
  }
  const url = URL.createObjectURL(await response.blob());
  try { await playVoiceUrl(url, signal); } finally { URL.revokeObjectURL(url); }
}

export async function playVoiceUrl(url: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const audio = new Audio(url);
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown) => {
      signal.removeEventListener("abort", abort);
      audio.onended = audio.onerror = null;
      audio.pause();
      if (error) reject(error); else resolve();
    };
    const abort = () => finish(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    audio.onended = () => finish();
    audio.onerror = () => finish(new Error("音频无法播放"));
    void audio.play().catch(finish);
  });
}
export function getProductionVoiceTemplate(assetId: string, version?: number, signal?: AbortSignal) {
  return fetchJson<{ template: ProductionVoiceTemplateView }>(`/production-voice-templates/${encodeURIComponent(assetId)}${version === undefined ? "" : `?version=${version}`}`, { signal });
}
export function saveProductionVoiceTemplate(input: { template: ProductionVoiceTemplate; baseVersion?: number; changelog?: string }, assetId?: string) {
  return fetchJson<{ template: ProductionVoiceTemplateView }>(`/production-voice-templates${assetId ? `/${encodeURIComponent(assetId)}` : ""}`, {
    method: assetId ? "PUT" : "POST", body: JSON.stringify(input),
  });
}
export function setProductionVoiceTemplateDeleted(assetId: string, deleted: boolean) {
  return fetchJson<{ ok: boolean }>(`/production-voice-templates/${encodeURIComponent(assetId)}${deleted ? "" : "/restore"}`, {
    method: deleted ? "DELETE" : "POST",
  });
}
export function getProductionVoiceTemplateVersions(assetId: string, signal?: AbortSignal) {
  return fetchJson<{ versions: { version: number; changelog: string; createdAt: string }[] }>(`/production-voice-templates/${encodeURIComponent(assetId)}/versions`, { signal });
}
export function setProductionVoiceTemplateVisibility(assetId: string, version: number, visibility: "private" | "unlisted" | "public") {
  return fetchJson<{ template: ProductionVoiceTemplateView }>(`/production-voice-templates/${encodeURIComponent(assetId)}/visibility`, {
    method: "POST", body: JSON.stringify({ version, visibility }),
  });
}
