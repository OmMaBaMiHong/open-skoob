import { agentEditableProfileExtra } from "@skoob/engine-contracts";
import { z } from "zod";
import { agentProfileExtra, type AgentCard } from "../agents/agent-sync.js";
import type { AgentRecord } from "../db/agent-store.js";

export const canonProfileKey = (uid: string) => `agent:${uid}:画像:快照`;

const prose = ["persona", "bio", "goal", "conflict", "appearance", "abilities", "relationships", "growth", "behavior"] as const;
const fields = z.object({
  persona: z.string(), bio: z.string(), goal: z.string(), conflict: z.string(), appearance: z.string(),
  abilities: z.string(), relationships: z.string(), growth: z.string(), behavior: z.string(),
  agentType: z.string(), tier: z.string(), plotWeight: z.number(), flowTags: z.array(z.string()),
  profileExtra: z.record(z.string(), z.unknown()), fieldStates: z.record(z.string(), z.unknown()),
  sourceAssetRefs: z.array(z.unknown()), sourceRevision: z.string(),
}).partial();
const event = z.object({ chapter: z.number().int().positive(), runId: z.string(), before: fields, after: fields });
type CanonFields = z.infer<typeof fields>;

export function canonProfileFields(card: AgentCard): CanonFields {
  return fields.parse({
    ...Object.fromEntries(prose.map(key => [key, typeof card[key] === "string" ? card[key] : ""])),
    agentType: card.type, tier: card.tier, plotWeight: card.plot_weight, flowTags: card.flow_tags ?? [],
    profileExtra: agentEditableProfileExtra(agentProfileExtra(card)), fieldStates: card.fieldStates ?? {},
    sourceAssetRefs: card.sourceAssetRefs ?? [], sourceRevision: card.sourceRevision ?? "",
  });
}

/** Each new revision contains one run. Older accepted revisions contained rolling lists of up to twenty runs. */
export function canonProfileAt(revisions: readonly string[], chapterEnd: number): CanonFields {
  const events = new Map<string, z.infer<typeof event>>();
  for (const revision of revisions) {
    let value: unknown;
    try { value = JSON.parse(revision); } catch { continue; }
    for (const raw of Array.isArray(value) ? value : [value]) {
      const parsed = event.safeParse(raw);
      if (parsed.success) events.set(parsed.data.runId, parsed.data);
    }
  }
  const ordered = [...events.values()].sort((left, right) => left.chapter - right.chapter);
  const prior: CanonFields = {};
  for (const [index, item] of ordered.entries()) {
    // Before the first evolution its original card is the only baseline. Once a dated card exists,
    // a field first seen in a later pre-image cannot fill a hole in that older snapshot.
    if (item.chapter > chapterEnd) return index === 0 ? item.before : prior;
    Object.assign(prior, item.before, item.after);
  }
  return prior;
}

/** Only stable identity is taken from today's roster. Unknown historical attributes stay empty. */
export function chapterBoundProfile(agent: AgentRecord, facts: CanonFields): AgentRecord {
  return {
    uid: agent.uid, name: agent.name, kind: agent.kind, origin: agent.origin, graphId: agent.graphId,
    ownerUserId: agent.ownerUserId, parentUid: null, fromTemplate: null, coverKey: "", status: agent.status,
    createdAt: agent.createdAt, updatedAt: agent.updatedAt,
    persona: "", bio: "", goal: "", conflict: "", appearance: "", abilities: "", relationships: "", growth: "",
    behavior: "", agentType: "", tier: "", plotWeight: 0, flowTags: [], profileExtra: {}, ...facts,
  };
}
