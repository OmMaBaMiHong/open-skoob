import type { AgentRecord } from "@skoob/core/db";

/** Both immediate and deferred projections use the actual saved roster record. */
export function projectAgentRecordToGraph(record: AgentRecord) {
  return {
    uid: record.uid,
    name: record.name,
    kind: record.kind,
    persona: record.persona,
    bio: record.bio,
    behavior: record.behavior,
    tier: record.tier,
    agentType: record.agentType,
    plotWeight: record.plotWeight,
    flowTags: record.flowTags,
    appearance: record.appearance,
    goal: record.goal,
    conflict: record.conflict,
    abilities: record.abilities,
    relationships: record.relationships,
    growth: record.growth,
    profileExtra: record.profileExtra,
    fieldStates: record.fieldStates,
    sourceAssetRefs: record.sourceAssetRefs,
    sourceRevision: record.sourceRevision,
    replaceKnownFields: true,
  } as const;
}
