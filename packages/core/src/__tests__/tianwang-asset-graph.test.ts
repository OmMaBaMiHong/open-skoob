import { describe, expect, it } from "vitest";
import type { TianwangNarrativeUnit } from "../tianwang/deconstructor.js";
import {
  TianwangAssetGraphSchema,
  buildTianwangAssetGraph,
  tianwangAssetGraphRevision,
} from "../tianwang/asset-graph.js";
import { createTianwangSourceSeed } from "../tianwang/source-seed.js";
import { TianwangCompleteAssetBundleSchema } from "../tianwang/assets.js";
import { assetBundle } from "./tianwang-asset-fixtures.js";

describe("Tianwang deterministic relationship graph", () => {
  it("projects seed, narrative, assets, relations and evidence without dangling refs", () => {
    const bundle = TianwangCompleteAssetBundleSchema.parse(assetBundle());
    const seed = createTianwangSourceSeed({
      bundle,
      draft: {
        id: "seed-book-1",
        title: "雨城录来源种子",
        premise: "调查与暴露同步升级。",
        openingSituation: "林簿进入雨城。",
        centralConflict: "真相与安全冲突。",
        protagonistAssetIds: ["character-lin"],
        factionAssetIds: ["faction-watch"],
        locationAssetIds: ["location-rain-city"],
        artifactAssetIds: ["artifact-mirror"],
        ruleAssetIds: ["rule-echo"],
        unresolvedForeshadowIds: [],
        evidenceNodeIds: ["chapter-1"],
      },
    });
    const graph = buildTianwangAssetGraph({ bundle, seed, narrativeUnits: [narrativeUnit()] });

    expect(graph.nodes.some((node) => node.kind === "seed")).toBe(true);
    expect(graph.nodes.some((node) => node.assetId === "character-lin")).toBe(true);
    expect(graph.edges).toContainEqual(expect.objectContaining({
      source: "asset:character-lin",
      target: "asset:artifact-mirror",
      kind: "holds",
    }));
    expect(() => TianwangAssetGraphSchema.parse({
      ...graph,
      edges: [...graph.edges, { id: "dangling", source: "missing", target: "asset:character-lin", kind: "related-to" }],
    })).toThrow(/missing|dangling/i);
  });

  it("keeps user layout outside the immutable graph revision", () => {
    const bundle = TianwangCompleteAssetBundleSchema.parse(assetBundle());
    const seed = createTianwangSourceSeed({
      bundle,
      draft: {
        id: "seed-book-1",
        title: "来源种子",
        premise: "调查与暴露。",
        openingSituation: "进入雨城。",
        centralConflict: "真相与安全。",
        protagonistAssetIds: ["character-lin"],
        factionAssetIds: [],
        locationAssetIds: [],
        artifactAssetIds: [],
        ruleAssetIds: [],
        unresolvedForeshadowIds: [],
        evidenceNodeIds: ["chapter-1"],
      },
    });
    const graph = buildTianwangAssetGraph({ bundle, seed, narrativeUnits: [narrativeUnit()] });
    const revision = tianwangAssetGraphRevision(graph);
    const layout = { "asset:character-lin": { x: 120, y: 80 } };

    expect(tianwangAssetGraphRevision(graph)).toBe(revision);
    expect(layout["asset:character-lin"]).toEqual({ x: 120, y: 80 });
  });
});

function narrativeUnit(): TianwangNarrativeUnit {
  return {
    id: "unit-1",
    title: "雨城开局",
    chapterStart: 1,
    chapterEnd: 1,
    goal: "调查玄镜",
    pressure: "身份暴露",
    reversal: "玄镜记录持有者",
    climax: "赤塔显影",
    payoff: "确认调查方向",
    dependencyIds: [],
    evidenceRefs: [{
      nodeId: "chapter-1",
      sourcePath: "chapters/1.md",
      startOffset: 0,
      endOffset: 10,
      contentSha256: "a".repeat(64),
    }],
  };
}
