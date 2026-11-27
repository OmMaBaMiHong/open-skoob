import { expect, it } from "vitest";
import type { AgentRecord } from "@skoob/core/db";
import { projectAgentRecordToGraph } from "./agent-profile-projection.js";

it("projects the saved roster classification, abilities, explicit empty values and provenance", () => {
  const record = { uid: "stable", name: "角色", kind: "location", tier: "major", agentType: "specialist", plotWeight: 75,
    persona: "", bio: "已保存经历", abilities: "能力", behavior: "策略", flowTags: [],
    profileExtra: { setting: "约束" }, fieldStates: { persona: "cleared" }, sourceAssetRefs: ["chapter:3"], sourceRevision: "rev" } as unknown as AgentRecord;
  expect(projectAgentRecordToGraph(record)).toMatchObject({ uid: "stable", name: "角色", kind: "location", tier: "major", agentType: "specialist", plotWeight: 75,
    abilities: "能力", behavior: "策略", persona: "", flowTags: [], profileExtra: record.profileExtra, fieldStates: record.fieldStates,
    sourceAssetRefs: record.sourceAssetRefs, sourceRevision: "rev", replaceKnownFields: true });
  expect(projectAgentRecordToGraph(record)).not.toHaveProperty("type");
});
