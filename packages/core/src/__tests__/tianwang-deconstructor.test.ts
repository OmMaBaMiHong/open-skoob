import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  TianwangDeconstructor,
  type TianwangAnalyzer,
  type TianwangSource,
} from "../tianwang/deconstructor.js";
import { tianwangIndexFixture } from "./tianwang-index-fixture.js";

const CHAPTER_TEXT = "x".repeat(20);
const SHA = createHash("sha256").update(CHAPTER_TEXT).digest("hex");

function deconstructor(currentAnalyzer: TianwangAnalyzer, evidenceText = CHAPTER_TEXT): TianwangDeconstructor {
  return new TianwangDeconstructor({
    analyzer: currentAnalyzer,
    readSource: async () => evidenceText,
  });
}

function novelIndex() {
  return tianwangIndexFixture({
    chapters: [CHAPTER_TEXT, CHAPTER_TEXT, CHAPTER_TEXT],
    sourceRevision: SHA,
  });
}

function source(overrides: Partial<TianwangSource> = {}): TianwangSource {
  return {
    sourceBookId: "book-1",
    title: "雨城录",
    author: "闻川",
    sourceSha256: SHA,
    license: "owned",
    ...overrides,
  };
}

function analyzer(overrides: Partial<TianwangAnalyzer> = {}): TianwangAnalyzer {
  return {
    async analyzeChapter(input) {
      return {
        value: {
          summary: `第${input.chapter.chapterNumber}章发生关键变化`,
          events: ["冲突升级"],
          stateChanges: ["主角获得新线索"],
          hooks: ["敌人真实目的未明"],
          readerRewards: ["兑现此前线索"],
          rhythmPosition: "escalation",
          evidenceNodeIds: [input.evidenceNodes[0]!.id],
        },
        usage: { tokens: 1, costUsd: 0 },
      };
    },
    async planNarrativeUnits() {
      return {
        value: [
          {
            id: "unit-1",
            title: "雨城试局",
            chapterStart: 1,
            chapterEnd: 2,
            goal: "找到失踪者",
            pressure: "追兵逼近",
            reversal: "盟友身份反转",
            climax: "钟楼对峙",
            payoff: "拿到地图",
            dependencyIds: [],
            evidenceNodeIds: ["chapter-1", "chapter-2"],
          },
          {
            id: "unit-2",
            title: "离城",
            chapterStart: 3,
            chapterEnd: 3,
            goal: "带地图离城",
            pressure: "城门封锁",
            reversal: "地图是诱饵",
            climax: "破门",
            payoff: "确认下一站",
            dependencyIds: ["unit-1"],
            evidenceNodeIds: ["chapter-3"],
          },
        ],
        usage: { tokens: 1, costUsd: 0 },
      };
    },
    async extractDomainAssets() {
      return {
        value: [
          { id: "character-1", type: "character", name: "沈砚", summary: "追查失踪案", evidenceNodeIds: ["chapter-1"] },
          { id: "rule-1", type: "rule", name: "回声律", summary: "钟声会暴露持图者", evidenceNodeIds: ["chapter-2"] },
        ],
        usage: { tokens: 1, costUsd: 0 },
      };
    },
    async buildReverseOutline() {
      return {
        value: [
          { id: "engine", type: "story-engine", title: "压力循环", summary: "调查、暴露、逃脱构成升级链", evidenceNodeIds: ["chapter-1", "chapter-2", "chapter-3"] },
        ],
        usage: { tokens: 1, costUsd: 0 },
      };
    },
    ...overrides,
  };
}

describe("TianwangDeconstructor", () => {
  it("rejects a source without an explicit license before analysis", async () => {
    const current = deconstructor(analyzer());
    const invalidSource = { ...source() } as Record<string, unknown>;
    delete invalidSource.license;

    await expect(current.deconstruct({ source: invalidSource, index: novelIndex() }))
      .rejects.toThrow(/license/i);
  });

  it("rejects chapter cards with missing or foreign evidence", async () => {
    const noEvidence = deconstructor(
      analyzer({
        async analyzeChapter() {
          return {
            value: {
              summary: "无证据结论",
              events: ["事件"],
              stateChanges: [],
              hooks: [],
              readerRewards: [],
              rhythmPosition: "setup",
              evidenceNodeIds: [],
            },
            usage: { tokens: 1, costUsd: 0 },
          };
        },
      }),
    );
    await expect(noEvidence.deconstruct({ source: source(), index: novelIndex() }))
      .rejects.toThrow(/chapter card.*evidence/i);

    const foreignEvidence = deconstructor(
      analyzer({
        async analyzeChapter(input) {
          return {
            value: {
              summary: "引用了其他章节",
              events: ["事件"],
              stateChanges: [],
              hooks: [],
              readerRewards: [],
              rhythmPosition: "setup",
              evidenceNodeIds: [input.chapter.chapterNumber === 1 ? "chapter-2" : input.evidenceNodes[0]!.id],
            },
            usage: { tokens: 1, costUsd: 0 },
          };
        },
      }),
    );
    await expect(foreignEvidence.deconstruct({ source: source(), index: novelIndex() }))
      .rejects.toThrow(/outside chapter/i);
  });

  it("rejects narrative unit gaps, overlap, and incomplete book coverage", async () => {
    const current = deconstructor(
      analyzer({
        async planNarrativeUnits() {
          return {
            value: [
              {
                id: "unit-1",
                title: "前段",
                chapterStart: 1,
                chapterEnd: 1,
                goal: "目标",
                pressure: "阻力",
                reversal: "反转",
                climax: "高潮",
                payoff: "兑现",
                dependencyIds: [],
                evidenceNodeIds: ["chapter-1"],
              },
              {
                id: "unit-2",
                title: "后段",
                chapterStart: 3,
                chapterEnd: 3,
                goal: "目标",
                pressure: "阻力",
                reversal: "反转",
                climax: "高潮",
                payoff: "兑现",
                dependencyIds: ["unit-1"],
                evidenceNodeIds: ["chapter-3"],
              },
            ],
            usage: { tokens: 1, costUsd: 0 },
          };
        },
      }),
    );

    await expect(current.deconstruct({ source: source(), index: novelIndex() }))
      .rejects.toThrow(/contiguous|coverage/i);
  });

  it("rejects domain assets and reverse conclusions without source evidence", async () => {
    const missingAssetEvidence = deconstructor(
      analyzer({
        async extractDomainAssets() {
          return {
            value: [{ id: "rule-1", type: "rule", name: "规则", summary: "无来源", evidenceNodeIds: [] }],
            usage: { tokens: 1, costUsd: 0 },
          };
        },
      }),
    );
    await expect(missingAssetEvidence.deconstruct({ source: source(), index: novelIndex() }))
      .rejects.toThrow(/domain asset.*evidence/i);

    const missingConclusionEvidence = deconstructor(
      analyzer({
        async buildReverseOutline() {
          return {
            value: [{ id: "engine", type: "story-engine", title: "结论", summary: "无来源", evidenceNodeIds: [] }],
            usage: { tokens: 1, costUsd: 0 },
          };
        },
      }),
    );
    await expect(missingConclusionEvidence.deconstruct({ source: source(), index: novelIndex() }))
      .rejects.toThrow(/reverse outline.*evidence/i);
  });

  it("produces evidence-bound chapter cards, causal units, assets, and reverse outline", async () => {
    const generation = await deconstructor(analyzer())
      .deconstruct({ source: source(), index: novelIndex() });
    const result = generation.value;

    expect(generation.usage).toEqual({ tokens: 6, costUsd: 0 });
    expect(result.schemaVersion).toBe(1);
    expect(result.chapterCards).toHaveLength(3);
    expect(result.narrativeUnits.map((unit) => [unit.chapterStart, unit.chapterEnd])).toEqual([[1, 2], [3, 3]]);
    expect(result.domainAssets.map((asset) => asset.type)).toEqual(["character", "rule"]);
    expect(result.chapterCards.every((card) => card.evidenceRefs.length > 0)).toBe(true);
    expect(result.reverseOutline[0]!.evidenceRefs.map((ref) => ref.nodeId)).toEqual(["chapter-1", "chapter-2", "chapter-3"]);
  });

  it("rejects stale index evidence before invoking the analyzer", async () => {
    let calls = 0;
    const current = deconstructor(analyzer({
      async analyzeChapter(input) {
        calls += 1;
        expect(input.evidence[0]?.text).toBe(CHAPTER_TEXT);
        return analyzer().analyzeChapter(input);
      },
    }), "changed source text");

    await expect(current.deconstruct({ source: source(), index: novelIndex() }))
      .rejects.toThrow(/stale.*evidence|digest/i);
    expect(calls).toBe(0);
  });
});
