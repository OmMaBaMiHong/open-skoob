import type { AgentRecord } from "../db/agent-store.js";
import type { AgentMediaLibrary } from "../agent-media/read.js";

export type AgentProfileFields = Readonly<Record<string, unknown>>;
const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const present = (value: unknown): boolean => value !== undefined && value !== null
  && !(typeof value === "string" && !value.trim()) && !(Array.isArray(value) && !value.length)
  && !(object(value) && !Object.keys(value).length);
const uidOf = (value: AgentProfileFields): string => String(value.uid ?? value.agentUid ?? value.agent_uid ?? "");

/** Current PG values win; historical projections only fill absent fields of the same UID. */
export function mergeCurrentAgentProfile(current: AgentProfileFields | AgentRecord | null | undefined,
  ...fallbacks: ReadonlyArray<AgentProfileFields | undefined>): Record<string, unknown> {
  const aliases: ReadonlyArray<readonly [string, ...string[]]> = [
    ["agentType", "agent_type"], ["plotWeight", "plot_weight", "plot_participation"],
    ["flowTags", "flow_tags"], ["profileExtra", "profile_extra"],
  ];
  const canonical = (input: AgentProfileFields): Record<string, unknown> => {
    const row = { ...input };
    for (const [key, ...keys] of aliases) {
      if (!present(row[key])) row[key] = keys.map(alias => row[alias]).find(present);
      if (key === "profileExtra" && typeof row[key] === "string") {
        try { const parsed = JSON.parse(row[key] as string); if (object(parsed)) row[key] = parsed; } catch { /* Preserve legacy prose as stored. */ }
      }
      if (present(row[key])) for (const alias of keys) row[alias] = row[key];
    }
    return row;
  };
  const primary = canonical({ ...current });
  const uid = uidOf(primary) || fallbacks.map(f => f && uidOf(f)).find(Boolean) || "";
  const fill = (target: Record<string, unknown>, source: AgentProfileFields) => {
    for (const [key, value] of Object.entries(source)) {
      if (!present(target[key]) && present(value)) target[key] = value;
      else if (object(target[key]) && object(value)) target[key] = fill({ ...target[key] }, value);
    }
    return target;
  };
  for (const fallback of fallbacks) {
    if (!fallback || uid && uidOf(fallback) && uidOf(fallback) !== uid) continue;
    fill(primary, canonical(fallback));
  }
  if (uid) primary.uid = uid;
  return primary;
}

export interface CurrentAgentProfile {
  readonly agentUid: string;
  readonly current: AgentRecord;
  readonly profile: Readonly<Record<string, unknown>>;
  readonly media: AgentMediaLibrary | null;
  readonly mediaRef: { readonly agentUid: string; readonly href: string };
}
export interface AgentProfileReadPorts {
  /** Existing UID policy, evaluated before reading current private fields or media. */
  authorize(uid: string): Promise<void>;
  readAgent(uid: string): Promise<AgentRecord | null>;
  readMedia(uid: string): Promise<AgentMediaLibrary | null>;
}

/** No model, projection write or retained cache: URLs are resolved by the existing media reader. */
export async function readCurrentAgentProfile(uid: string, ports: AgentProfileReadPorts,
  fallback?: AgentProfileFields): Promise<CurrentAgentProfile | null> {
  await ports.authorize(uid);
  const current = await ports.readAgent(uid);
  if (!current) return null;
  const media = await ports.readMedia(uid);
  return { agentUid: current.uid, current, profile: mergeCurrentAgentProfile(current, fallback), media,
    mediaRef: { agentUid: current.uid, href: `/api/v1/agents/${encodeURIComponent(current.uid)}/media` } };
}
