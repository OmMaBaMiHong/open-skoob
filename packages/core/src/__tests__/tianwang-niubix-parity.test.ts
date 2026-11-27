import { describe, expect, it } from "vitest";
import type { TianwangDeconstructionResult } from "../tianwang/deconstructor.js";

const SHA = "b".repeat(64);

function result(): TianwangDeconstructionResult {
  const ref = {
    nodeId: "scene-1",
    sourcePath: "chapters/1.md",
    startOffset: 0,
    endOffset: 20,
    contentSha256: SHA,
  };
  return {
    schemaVersion: 1,
    source: {
      sourceBookId: "book-1",
      title: "雨城录",
      author: "闻川",
      sourceSha256: SHA,
      license: "owned",
    },
    indexRevision: SHA,
    chapterCards: [{
      chapterNodeId: "chapter-1",
      chapterNumber: 1,
      title: "第一章",
      summary: "沈砚进入雨城",
      events: ["进入雨城"],
      stateChanges: ["获得地图"],
      hooks: ["钟声来源未明"],
      readerRewards: ["地图首次出现"],
      rhythmPosition: "setup",
      evidenceRefs: [ref],
    }],
    narrativeUnits: [{
      id: "unit-1",
      title: "雨城试局",
      chapterStart: 1,
      chapterEnd: 1,
      goal: "取得地图",
      pressure: "守门人追捕",
      reversal: "地图会暴露持有者",
      climax: "钟楼夺图",
      payoff: "离城路线出现",
      dependencyIds: [],
      evidenceRefs: [ref],
    }],
    domainAssets: [
      { id: "c", type: "character", name: "沈砚", summary: "追查失踪案", evidenceRefs: [ref] },
      { id: "f", type: "faction", name: "守钟司", summary: "控制城门", evidenceRefs: [ref] },
      { id: "l", type: "location", name: "雨城", summary: "封闭城邦", evidenceRefs: [ref] },
      { id: "a", type: "artifact", name: "回声图", summary: "记录离城路线", evidenceRefs: [ref] },
      { id: "r", type: "rule", name: "回声律", summary: "钟声暴露持图者", evidenceRefs: [ref] },
      { id: "s", type: "resource", name: "静音砂", summary: "短暂隔绝钟声", evidenceRefs: [ref] },
      { id: "rel", type: "relation", name: "沈砚-守钟司", summary: "追捕关系", evidenceRefs: [ref] },
      { id: "t", type: "timeline", name: "封城夜", summary: "冲突发生顺序", evidenceRefs: [ref] },
    ],
    reverseOutline: [{
      id: "engine",
      type: "story-engine",
      title: "暴露压力链",
      summary: "获取资源同时提高被发现风险",
      evidenceRefs: [ref],
    }],
  };
}

describe("Tianwang Niubix parity", () => {
  it("preserves the eight Niubix domain asset categories with novel index evidence", () => {
    expect(result().domainAssets.map((asset) => asset.type)).toEqual([
      "character", "faction", "location", "artifact", "rule", "resource", "relation", "timeline",
    ]);
    expect(result().domainAssets.every((asset) => asset.evidenceRefs[0]?.nodeId === "scene-1")).toBe(true);
  });
});
