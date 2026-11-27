import { describe, expect, it, vi } from "vitest";
import {
  planTianwangNovelReference,
  type TianwangContinuationSimulationPort,
} from "../tianwang/novel-reference.js";
import { UnifiedBookSkillSchema, type UnifiedBookSkill } from "../tianwang/template.js";

describe("Tianwang novel reference modes", () => {
  it("creates an isolated fanfic branch from evidence owned by exactly one Skill", async () => {
    const source = skill("novel-source-rain-aaaaaaaaaaaa", "rain", "沈砚");
    await expect(planTianwangNovelReference({
      request: { mode: "fanfic", skillIds: [source.id], branchEvidenceNodeId: "chapter-1", entrant: "异界访客" },
      skills: [source],
    })).resolves.toMatchObject({
      mode: "fanfic",
      sourceSkillIds: [source.id],
      sourceFactsImmutable: true,
      targetBranchId: expect.stringMatching(/^fanfic-/u),
    });
    await expect(planTianwangNovelReference({
      request: { mode: "fanfic", skillIds: [source.id], branchEvidenceNodeId: "missing", entrant: "异界访客" },
      skills: [source],
    })).rejects.toThrow(/evidence/i);
  });

  it("creates explicit source-to-target mappings for transformation without reusing source entity ids", async () => {
    const source = skill("novel-source-rain-aaaaaaaaaaaa", "rain", "沈砚");
    const result = await planTianwangNovelReference({
      request: {
        mode: "transformation",
        skillIds: [source.id],
        transformations: [{ sourceConcept: "公司", targetConcept: "宗门" }, { sourceConcept: "都市", targetConcept: "洪荒" }],
      },
      skills: [source],
    });
    expect(result).toMatchObject({ mode: "transformation", sourceFactsImmutable: true, surfaceCopyPolicy: "structured-only" });
    if (result.mode !== "transformation") throw new Error("expected transformation");
    expect(result.mappings).toEqual([
      expect.objectContaining({ sourceConcept: "公司", targetConcept: "宗门", targetId: expect.stringMatching(/^target-/u) }),
      expect.objectContaining({ sourceConcept: "都市", targetConcept: "洪荒", targetId: expect.stringMatching(/^target-/u) }),
    ]);
  });

  it("requires a real approved Tianyan result when continuation simulation is enabled", async () => {
    const source = skill("novel-source-rain-aaaaaaaaaaaa", "rain", "沈砚");
    const request = {
      mode: "continuation" as const,
      skillIds: [source.id] as [string],
      cutoffEvidenceNodeId: "chapter-1",
      timeJump: "十年后",
      useTianyan: true,
    };
    await expect(planTianwangNovelReference({ request, skills: [source] })).rejects.toThrow(/Tianyan.*required/i);

    const simulate = vi.fn<TianwangContinuationSimulationPort["simulate"]>(async () => ({
      runId: "tianyan-run-1",
      artifactRevision: "c".repeat(64),
      reviewDecision: "approved",
    }));
    const result = await planTianwangNovelReference({ request, skills: [source], tianyan: { simulate } });
    expect(simulate).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ mode: "continuation", simulation: { runId: "tianyan-run-1", reviewDecision: "approved" } });
  });

  it("plans fusion with one real mother and new creative rules without a fabricated second source", async () => {
    const source = skill("novel-source-single-aaaaaaaaaaaa", "single", "沈砚");
    const result = await planTianwangNovelReference({ skills: [source], request: {
      mode: "hybrid", skillIds: [source.id], sources: [{ skillId: source.id, role: "world", weight: 1 }],
      conflictPolicy: "author-review", conflicts: [{ id: "new-rule", skillIds: [source.id], resolution: "新规则只作用于新主角，不改变母本已核实事实" }],
    } });
    expect(result.sourceSkillIds).toEqual([source.id]);
    expect(result).toMatchObject({ mode: "hybrid", namespacedAssets: [{ namespace: source.id, graphId: source.graphId }] });
  });

  it("namespaces hybrid assets and rejects unresolved cross-Skill rule conflicts", async () => {
    const rain = skill("novel-source-rain-aaaaaaaaaaaa", "rain", "沈砚");
    const mirror = skill("novel-source-mirror-bbbbbbbbbbbb", "mirror", "陆明");
    const baseRequest = {
      mode: "hybrid" as const,
      skillIds: [rain.id, mirror.id],
      sources: [
        { skillId: rain.id, role: "world" as const, weight: 0.6 },
        { skillId: mirror.id, role: "plot" as const, weight: 0.4 },
      ],
      conflictPolicy: "author-review" as const,
    };
    await expect(planTianwangNovelReference({
      request: { ...baseRequest, conflicts: [{ id: "rule-1", skillIds: [rain.id, mirror.id], resolution: "" }] },
      skills: [rain, mirror],
    })).rejects.toThrow(/conflict.*review/i);

    const result = await planTianwangNovelReference({
      request: { ...baseRequest, conflicts: [{ id: "rule-1", skillIds: [rain.id, mirror.id], resolution: "以雨城规则为外层，镜界规则仅在遗迹生效" }] },
      skills: [rain, mirror],
    });
    expect(result).toMatchObject({ mode: "hybrid", conflictPolicy: "author-review", sourceFactsImmutable: true });
    if (result.mode !== "hybrid") throw new Error("expected hybrid");
    expect(result.namespacedAssets.map((asset) => asset.namespace)).toEqual([rain.id, mirror.id]);
  });
});

function skill(id: string, sourceBookId: string, characterName: string): UnifiedBookSkill {
  const revision = id.includes("rain") ? "a".repeat(64) : "b".repeat(64);
  return UnifiedBookSkillSchema.parse({
    id,
    name: `${sourceBookId} Skill`,
    description: "test",
    whenToUse: "test",
    triggers: [],
    sessionKinds: [],
    promptPacks: [],
    toolHints: [],
    contextNeeds: [],
    body: "test",
    source: "project",
    kind: "novel-source",
    version: 2,
    sourceBookId,
    bookPath: `books/${sourceBookId}`,
    graphId: sourceBookId,
    license: "owned",
    genre: "悬疑",
    sourceRevision: revision,
    indexRevision: revision,
    capabilities: ["query-index", "read-asset", "read-evidence", "explore-graph", "fanfic", "transformation", "continuation", "hybrid"],
    queryScope: { maxEvidenceCharactersPerCall: 4_000, maxResultsPerCall: 8 },
    summary: {
      style: { perspective: "p", narrativeDistance: "n", proseRhythm: "r", dialoguePattern: "d", suspensePattern: "s" },
      worldview: { era: "", setting: "", socialOrder: "", powerSystem: "", coreConflict: "", hardRules: [] },
      volumes: [],
      cycles: [],
      agents: [{
        tier: "major", name: characterName, type: "protagonist", persona: "角色", appearance: "a",
        bio: "b", goal: "g", conflict: "c", abilities: "ab", relationships: "rel", growth: "gr",
        plot_weight: 90, flow_tags: [],
      }],
      settings: [],
    },
  });
}
