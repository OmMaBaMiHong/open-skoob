import { describe, expect, it } from "vitest";
import {
  TianwangCompleteAssetBundleSchema,
} from "../tianwang/assets.js";
import { createTianwangSourceSeed } from "../tianwang/source-seed.js";
import { assetBundle } from "./tianwang-asset-fixtures.js";

describe("Tianwang complete asset bundle and source seed", () => {
  it("requires complete evidence-backed long-novel assets", () => {
    const bundle = TianwangCompleteAssetBundleSchema.parse(assetBundle());
    expect(bundle.domain.characters[0]?.name).toBe("林簿");
    expect(bundle.foreshadows[0]?.status).toBe("paid-off");

    expect(() => TianwangCompleteAssetBundleSchema.parse({
      ...assetBundle(),
      opening: { ...assetBundle().opening, evidenceRefs: [] },
    })).toThrow();
    expect(() => TianwangCompleteAssetBundleSchema.parse({
      ...assetBundle(),
      worldview: undefined,
    })).toThrow();
  });

  it("preserves new domain collections and seed extension fields without subtype rejection", () => {
    const original = assetBundle();
    const novelAsset = { ...original.domain.characters[0]!, type: "集体记忆", memoryRules: ["互换"] };
    const bundle = TianwangCompleteAssetBundleSchema.parse({ ...original, reverseOutline: [], domain: { ...original.domain, characters: [novelAsset], memoryFields: [{ ...novelAsset, id: "memory-field" }], motifs: ["爱", "失忆"], structuralNotes: [{ focus: "插叙" }] } });
    const seed = createTianwangSourceSeed({ bundle, draft: { id: "seed-open", title: "开放种子", protagonistAssetIds: [novelAsset.id], evidenceNodeIds: ["chapter-1"], extraWritingPattern: "记忆叙事" } });
    expect(seed.extraWritingPattern).toBe("记忆叙事");
    expect(bundle.domain.motifs).toEqual(["爱", "失忆"]);
    expect(bundle.domain.structuralNotes).toEqual([{ focus: "插叙" }]);
    expect(bundle.domain.memoryFields).toEqual([{ ...novelAsset, id: "memory-field" }]);
  });

  it("creates a source seed only from resolvable assets and evidence", () => {
    const bundle = TianwangCompleteAssetBundleSchema.parse(assetBundle());
    const seed = createTianwangSourceSeed({
      bundle,
      draft: {
        id: "seed-book-1",
        title: "雨城录来源种子",
        premise: "调查玄镜会同步增加身份暴露风险。",
        openingSituation: "林簿进入雨城并发现玄镜。",
        centralConflict: "取得真相与避免暴露不可兼得。",
        protagonistAssetIds: ["character-lin"],
        factionAssetIds: ["faction-watch"],
        locationAssetIds: ["location-rain-city"],
        artifactAssetIds: ["artifact-mirror"],
        ruleAssetIds: ["rule-echo"],
        unresolvedForeshadowIds: [],
        evidenceNodeIds: ["chapter-1"],
      },
    });

    expect(seed.protagonistAssetIds).toEqual(["character-lin"]);
    expect(seed.evidenceRefs[0]?.nodeId).toBe("chapter-1");
    expect(() => createTianwangSourceSeed({
      bundle,
      draft: {
        id: seed.id,
        title: seed.title,
        premise: seed.premise,
        openingSituation: seed.openingSituation,
        centralConflict: seed.centralConflict,
        protagonistAssetIds: ["character-missing"],
        factionAssetIds: seed.factionAssetIds,
        locationAssetIds: seed.locationAssetIds,
        artifactAssetIds: seed.artifactAssetIds,
        ruleAssetIds: seed.ruleAssetIds,
        unresolvedForeshadowIds: seed.unresolvedForeshadowIds,
        evidenceNodeIds: ["chapter-1"],
      },
    })).toThrow(/character-missing.*not found/i);
  });
});
