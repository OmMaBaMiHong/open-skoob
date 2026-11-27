import { useEffect, useState, useSyncExternalStore } from "react";
import { AUTH_CHANGED_EVENT, readAuth } from "../../lib/auth-storage";
import { fetchJson } from "../../lib/api";
import { AGENT_MEDIA_CHANGED, getAgentProductionMedia, type ProductionAgentMediaLibrary } from "../../lib/production-api";
import type { ProductionVoiceSelection } from "../../lib/production-voice-templates-api";
import { localCompanionArtworkBase } from "../../lib/local-companion-artwork";

export const companionSkins = {
  bluefish: { label: "蓝色大肥鱼", credit: "fywdy", source: "https://github.com/fywdy/chatgpt-chibi-pets/tree/d5bbb27c79e5c08e8b8ab44d4023cd35a67418e2/deepseek-whale-maid-chibi-v4/qa/previews" },
  liang: { label: "肌肉梁文锋", credit: "RaphaelXie", source: "https://codex-pets.net/#/pets/muscle-liang-realistic" },
  sam: { label: "奥特曼", credit: "afeefuddin", source: "https://codex-pets.net/#/pets/sam" },
  claude: { label: "Claude 娘", credit: "fywdy", source: "https://github.com/fywdy/chatgpt-chibi-pets/tree/d5bbb27c79e5c08e8b8ab44d4023cd35a67418e2/claude-orange-scholar-chibi-v3/qa/previews" },
} as const;

export type CompanionSkin = keyof typeof companionSkins;
export const companionSkinIds = Object.keys(companionSkins) as CompanionSkin[];
export type CompanionArtwork = { image: string; still: string };
export type CompanionProfile = { skin: CompanionSkin; line: string; artworks: Partial<Record<CompanionSkin, CompanionArtwork>>; voice?: ProductionVoiceSelection; portraitMediaId?: number; portraitMode?: "character" | "preset" | "none" };
type CompanionSettings = Pick<CompanionProfile, "skin" | "line" | "portraitMode"> & { portraitMediaId: number | null; voice: ProductionVoiceSelection | null };
type CompanionRecord = { settings: CompanionSettings | null; agentUid: string | null };
export type DesktopCompanionPreferences = {
  subjectId: string;
  skin: CompanionSkin;
  visible: boolean;
  artworks: Partial<Record<CompanionSkin, CompanionArtwork>>;
  profiles?: Record<string, CompanionProfile>;
};

const preferenceEvent = "skoob:desktop-companion-changed";
const savedEvent = "skoob:companion-database-saved";
const empty: DesktopCompanionPreferences = { subjectId: "", skin: "bluefish", visible: false, artworks: {} };
const storageKey = (ownerId: string) => `skoob.desktop-companion.${ownerId}`;

function readPreference(): string {
  const ownerId = readAuth()?.userId;
  if (!ownerId) return "";
  try { return localStorage.getItem(storageKey(ownerId)) ?? ""; } catch { return ""; }
}

function subscribe(listener: () => void): () => void {
  for (const event of [preferenceEvent, AUTH_CHANGED_EVENT, "storage"]) window.addEventListener(event, listener);
  return () => {
    for (const event of [preferenceEvent, AUTH_CHANGED_EVENT, "storage"]) window.removeEventListener(event, listener);
  };
}

export function useDesktopCompanionPreferences(): DesktopCompanionPreferences {
  const serialized = useSyncExternalStore(subscribe, readPreference, () => "");
  return parsePreference(serialized);
}

export function readDesktopCompanionPreferences(ownerId: string): DesktopCompanionPreferences {
  return readAuth()?.userId === ownerId ? parsePreference(readPreference()) : empty;
}

function parsePreference(serialized: string): DesktopCompanionPreferences {
  if (!serialized) return empty;
  try {
    const preference = JSON.parse(serialized) as Partial<DesktopCompanionPreferences>;
    if (!preference.skin || !companionSkinIds.includes(preference.skin)) return empty;
    return {
      subjectId: typeof preference.subjectId === "string" ? preference.subjectId : "",
      skin: preference.skin,
      visible: preference.visible === true,
      artworks: preference.artworks ?? {},
      profiles: preference.profiles,
    };
  } catch { return empty; }
}

export function saveDesktopCompanionPreferences(ownerId: string, preference: DesktopCompanionPreferences): void {
  if (readAuth()?.userId !== ownerId) throw new Error("账号已切换，请重新选择形象。");
  localStorage.setItem(storageKey(ownerId), JSON.stringify(preference));
  window.dispatchEvent(new Event(preferenceEvent));
}

export function companionProfile(preference: DesktopCompanionPreferences, subjectId: string): CompanionProfile {
  const configured = preference.profiles && Object.hasOwn(preference.profiles, subjectId) ? preference.profiles[subjectId] : undefined;
  if (configured && companionSkinIds.includes(configured.skin)) return configured;
  const assigned = preference.subjectId === subjectId;
  return { skin: assigned ? preference.skin : "bluefish", line: "想聊点什么？",
    artworks: assigned ? preference.artworks : {}, portraitMode: subjectId && !assigned ? "character" : undefined };
}

export function companionArtwork(preference: Pick<CompanionProfile, "skin" | "artworks">): CompanionArtwork | undefined {
  const imported = preference.artworks[preference.skin];
  if (imported) return imported;
  const base = localCompanionArtworkBase(preference.skin);
  return base ? { image: `${base}.webp`, still: `${base}-still.webp` } : undefined;
}

export function configuredCompanionArtwork(profile: CompanionProfile, portrait?: CompanionArtwork) {
  if (profile.portraitMediaId || profile.portraitMode === "character") return portrait;
  if (profile.portraitMode === "preset") return companionArtwork(profile);
  return portrait ?? (profile.portraitMode === "none" ? undefined : companionArtwork(profile));
}

export function useSavedCompanion(ownerId: string | undefined, subjectId: string) {
  const [stored, setStored] = useState<{ key: string; value: CompanionRecord }>();
  const [revision, setRevision] = useState(0);
  const key = JSON.stringify([ownerId, subjectId]);
  useEffect(() => {
    if (!ownerId || !subjectId) return;
    const controller = new AbortController();
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<{ key: string; settings: CompanionSettings }>).detail;
      if (detail.key !== key) return;
      setStored(current => current?.key === key ? { key, value: { ...current.value, settings: detail.settings } } : current);
      setRevision(current => current + 1);
    };
    void readSavedCompanion(subjectId, controller.signal)
      .then(value => { if (!controller.signal.aborted) setStored({ key, value }); }).catch(() => {});
    window.addEventListener(savedEvent, receive);
    return () => { controller.abort(); window.removeEventListener(savedEvent, receive); };
  }, [key, ownerId, subjectId, revision]);
  return stored?.key === key ? stored.value : undefined;
}

const companionSettingsPath = (id: string) => `/soul/subjects/${encodeURIComponent(id)}/companion`;
export function readSavedCompanion(subjectId: string, signal?: AbortSignal) {
  return fetchJson<CompanionRecord>(companionSettingsPath(subjectId), { signal, cache: "no-store" });
}

export async function saveCompanionProfile(ownerId: string, subjectId: string, profile: CompanionProfile) {
  const data: CompanionSettings = { skin: profile.skin, line: profile.line, portraitMode: profile.portraitMode, portraitMediaId: profile.portraitMediaId ?? null, voice: profile.voice ?? null };
  const result = await fetchJson<{ settings: CompanionSettings }>(companionSettingsPath(subjectId), { method: "PUT", body: JSON.stringify(data) });
  if (readAuth()?.userId === ownerId) window.dispatchEvent(new CustomEvent(savedEvent, { detail: { key: JSON.stringify([ownerId, subjectId]), settings: result.settings } }));
}

export function resolveCompanionProfile(local: CompanionProfile, saved: CompanionRecord | undefined): CompanionProfile {
  const settings = saved?.settings;
  return settings ? { ...local, ...settings, portraitMediaId: settings.portraitMediaId ?? undefined, voice: settings.voice ?? undefined } : local;
}

export function useCompanionMedia(ownerId: string | undefined, agentUid?: string | null) {
  const [result, setResult] = useState<{ key: string; library: ProductionAgentMediaLibrary }>();
  const key = JSON.stringify([ownerId, agentUid]);
  useEffect(() => {
    if (!ownerId || !agentUid) return;
    let request: AbortController | undefined;
    function refresh(event?: Event) {
      if (!agentUid || (event && (event as CustomEvent<string>).detail !== agentUid)) return;
      request?.abort();
      const controller = new AbortController();
      request = controller;
      void getAgentProductionMedia(agentUid, controller.signal).then(library => {
        if (!controller.signal.aborted) setResult({ key, library });
      }).catch(() => {});
    }
    refresh();
    window.addEventListener(AGENT_MEDIA_CHANGED, refresh);
    return () => { request?.abort(); window.removeEventListener(AGENT_MEDIA_CHANGED, refresh); };
  }, [key, ownerId, agentUid]);
  return result?.key === key ? result.library : undefined;
}

export function companionPortrait(library: ProductionAgentMediaLibrary | undefined, mediaId?: number): CompanionArtwork | undefined {
  const url = library?.media.find(item => item.mediaType === "image" && (mediaId ? item.id === mediaId : item.isPrimary))?.url;
  return url ? { image: url, still: url } : undefined;
}

export async function readCompanionArtwork(file: File): Promise<CompanionArtwork> {
  const image = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("无法读取形象文件。"));
    reader.readAsDataURL(file);
  });
  const source = new Image();
  source.src = image;
  await source.decode();
  const canvas = document.createElement("canvas");
  canvas.width = source.naturalWidth;
  canvas.height = source.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法制作减少动效时使用的静态形象。");
  context.drawImage(source, 0, 0);
  return { image, still: canvas.toDataURL("image/webp") };
}
