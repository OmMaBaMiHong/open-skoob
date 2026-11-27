import { afterEach, describe, expect, it, vi } from "vitest";
import type { LLMClient } from "@skoob/core";
import * as coreModule from "@skoob/core";
import type { RawTrendItem } from "../model.js";
import type { TrendSignalCluster } from "../signal-cluster.js";
import { approveSimulationSeed, createTianmoEntityAnalysis } from "@skoob/core";
import {
  TianmoFictionalizer,
  TianmoFictionalizerLLMAgent,
  type TianmoFictionalizerAgent,
} from "../fictionalizer.js";

const item: RawTrendItem = {
  id: "event-1",
  sourceId: "news",
  sourceUrl: "https://news.example/1",
  title: "张三在上海宣布规则突变",
  summary: "张三说：“我就是规则。”",
  capturedAt: "2026-07-25T02:00:00.000Z",
  contentSha256: "a".repeat(64),
};
const cluster: TrendSignalCluster = {
  id: "signal-1",
  trendSnapshotId: "snapshot-1",
  title: item.title,
  itemIds: [item.id],
  sourceIds: [item.sourceId],
  score: { freshness: 1, rankMomentum: 0, engagementGrowth: 0, crossSourceSpread: 1, persistence: 0, dramaticPotential: 1, duplicatePenalty: 0, total: 0.6 },
};

const client: LLMClient = {
  provider: "openai",
  apiFormat: "chat",
  stream: false,
  defaults: { temperature: 0.7, maxTokens: 4_096, thinkingBudget: 0, extra: {} },
};

describe("Tianmo fictionalizer", () => {
  afterEach(() => vi.restoreAllMocks());

  it("removes direct quotes, enforces migration, and produces an approvable low-risk seed", async () => {
    const generate = vi.fn<TianmoFictionalizerAgent["generate"]>(async (request) => {
      expect(request.sourceMaterials.join("\n")).not.toContain("我就是规则");
      expect(request.directionSkills).toEqual([{
        id: "project-alchemy",
        name: "宗门炼金",
        body: "把现实组织冲突转成宗门、丹方与资源配额冲突。",
      }]);
      return {
        premise: "浮空城的能源配给章程突然更换，候选继承人必须在封锁前证明资格。",
        titleCandidates: ["浮空城资格战", "配给章程", "双印之城"],
        synopsis: "浮空城的资格规则一夜突变，候选继承人与守门人在能源封锁倒计时中博弈。",
        kind: "story",
        incitingIncident: "旧印章在议事前夜失效。",
        actors: [
          { id: "candidate", role: "候选人", publicGoal: "恢复资格", hiddenGoal: "查明印章失效原因", resources: ["旧账册"], constraints: ["无法公开血统"] },
          { id: "gatekeeper", role: "守门人", publicGoal: "维持秩序", hiddenGoal: "延迟交接", resources: ["审议权"], constraints: ["必须遵守章程"] },
        ],
        factions: ["旧议会", "新配给署"],
        locations: ["浮空城"],
        rules: ["资格只能由双重印章确认"],
        triggers: ["能源封锁倒计时"],
        detectedEntities: [
          { kind: "person", name: "张三", mentions: [{ sourceEventId: "event-1", excerpt: "张三在上海宣布规则突变" }] },
          { kind: "location", name: "上海", mentions: [{ sourceEventId: "event-1", excerpt: "张三在上海宣布规则突变" }] },
        ],
        industryShift: "公共能源配给",
        locationShift: "架空浮空城",
        timeShift: "无现实日期的架空纪年",
        usageTokens: 1200,
      };
    });
    const seed = await new TianmoFictionalizer({ generate }).fictionalize({
      cluster,
      requestKey: "run-1:signal-1",
      items: [item],
      genre: "玄幻",
      constraints: [],
      protectedTerms: [],
      directionSkills: [{ id: "project-alchemy", name: "宗门炼金", body: "把现实组织冲突转成宗门、丹方与资源配额冲突。" }],
      signal: new AbortController().signal,
    });
    expect(seed.status).toBe("draft");
    expect(seed.usageTokens).toBe(1200);
    expect(seed.titleCandidates).toEqual(["浮空城资格战", "配给章程", "双印之城"]);
    expect(seed.synopsis).toContain("浮空城");
    expect(seed.kind).toBe("story");
    expect(JSON.stringify({
      premise: seed.premise,
      incitingIncident: seed.incitingIncident,
      actors: seed.actors,
      factions: seed.factions,
      locations: seed.locations,
      rules: seed.rules,
      triggers: seed.triggers,
    })).not.toMatch(/张三|上海|我就是规则/u);
    expect(seed.transformationReport.similarityRisk).toBe("low");
    expect(seed.entityAnalysis.detectedEntities).toEqual([
      expect.objectContaining({ kind: "person", name: "张三", evidence: [expect.objectContaining({ sourceEventId: "event-1", sourceUrl: item.sourceUrl })] }),
      expect.objectContaining({ kind: "location", name: "上海", evidence: [expect.objectContaining({ sourceEventId: "event-1", sourceUrl: item.sourceUrl })] }),
    ]);
    expect(seed.entityAnalysis.status).toBe("pending");
    expect(() => approveSimulationSeed(seed, {
      status: "approved",
      analysisDigest: seed.entityAnalysis.digest,
      reviewedAt: "2026-07-25T03:00:00.000Z",
      reviewer: "author",
      emptyAnalysisConfirmed: false,
      resolutions: seed.entityAnalysis.detectedEntities.map((entity) => ({ entityId: entity.id, resolution: "confirmed_removed" as const })),
    })).not.toThrow();
  });

  it("rejects output that retains protected real-world names", async () => {
    const agent: TianmoFictionalizerAgent = {
      async generate() {
        return {
          premise: "张三继续控制上海的规则。",
          titleCandidates: ["规则之城"],
          synopsis: "架空城市的规则故事。",
          kind: "story",
          incitingIncident: "规则变化。",
          actors: [
            { id: "a", role: "发起者", publicGoal: "推进规则", hiddenGoal: "", resources: [], constraints: [] },
            { id: "b", role: "守门人", publicGoal: "阻止规则", hiddenGoal: "", resources: [], constraints: [] },
          ],
          factions: ["甲", "乙"], locations: ["上海"], rules: ["规则"], triggers: ["变化"],
          detectedEntities: [
            { kind: "person", name: "张三", mentions: [{ sourceEventId: "event-1", excerpt: "张三在上海宣布规则突变" }] },
            { kind: "location", name: "上海", mentions: [{ sourceEventId: "event-1", excerpt: "张三在上海宣布规则突变" }] },
          ],
          industryShift: "能源", locationShift: "架空城市", timeShift: "架空纪年",
          usageTokens: 80,
        };
      },
    };
    await expect(new TianmoFictionalizer(agent).fictionalize({ cluster, requestKey: "run-1:signal-1", items: [item], genre: "玄幻", constraints: [], protectedTerms: ["张三", "上海"], signal: new AbortController().signal }))
      .rejects.toThrow(/protected|张三|上海/i);
  });

  it("drops detected entities whose evidence is not present in the source cluster", async () => {
    const agent: TianmoFictionalizerAgent = {
      async generate() {
        return {
          premise: "架空城邦发生资格冲突。",
          titleCandidates: ["资格凭证"],
          synopsis: "架空城邦的资格冲突故事。",
          kind: "brief",
          incitingIncident: "旧凭证失效。",
          actors: [
            { id: "a", role: "候选人", publicGoal: "恢复资格", hiddenGoal: "", resources: [], constraints: [] },
            { id: "b", role: "守门人", publicGoal: "维持秩序", hiddenGoal: "", resources: [], constraints: [] },
          ],
          factions: ["旧议会"], locations: ["架空城"], rules: ["双凭证"], triggers: ["封锁"],
          detectedEntities: [{ kind: "organization", name: "不存在的机构", mentions: [{ sourceEventId: "event-1", excerpt: "来源里没有这段话" }] }],
          industryShift: "能源", locationShift: "架空城市", timeShift: "架空纪年", usageTokens: 80,
        };
      },
    };
    const seed = await new TianmoFictionalizer(agent).fictionalize({ cluster, requestKey: "run-1:signal-1", items: [item], genre: "玄幻", constraints: [], protectedTerms: [], signal: new AbortController().signal });
    expect(seed.entityAnalysis.detectedEntities).toEqual([]);
  });

  it("requires explicit author confirmation even when entity detection is empty", () => {
    const analysis = createTianmoEntityAnalysis("signal-1", []);
    const safeSeed = {
      id: "seed:empty",
      sourceClusterId: "signal-1",
      trendSnapshotIds: ["snapshot-1"],
      status: "draft" as const,
      genre: "玄幻",
      premise: "架空冲突。",
      incitingIncident: "规则变化。",
      actors: [
        { id: "a", role: "候选人", publicGoal: "恢复资格", hiddenGoal: "", resources: [], constraints: [] },
        { id: "b", role: "守门人", publicGoal: "维持秩序", hiddenGoal: "", resources: [], constraints: [] },
      ],
      factions: ["旧议会"], locations: ["架空城"], rules: ["双凭证"], triggers: ["封锁"],
      sourceEventIds: ["event-1"], entityAnalysis: analysis,
      transformationReport: { quotesRemoved: 0, protectedTermHashes: [], industryShift: "能源", locationShift: "架空城", timeShift: "架空纪年", similarityScore: 0, similarityRisk: "low" as const },
      usageTokens: 0,
    };
    expect(() => approveSimulationSeed(safeSeed, {
      status: "approved",
      analysisDigest: analysis.digest,
      reviewedAt: "2026-07-25T03:00:00.000Z",
      reviewer: "author",
      emptyAnalysisConfirmed: false,
      resolutions: [],
    })).toThrow(/empty entity analysis/i);
  });

  it("uses the real Skoob provider port with strict JSON and reported token usage", async () => {
    const signal = new AbortController().signal;
    const chat = vi.spyOn(coreModule, "chatCompletion").mockResolvedValue({
      content: JSON.stringify({
        premise: "架空城邦的资格规则突然变化。",
        titleCandidates: ["资格规则", "凭证之城", "封锁纪元"],
        synopsis: "架空城邦的资格规则突变引发的博弈。",
        kind: "story",
        incitingIncident: "凭证失效。",
        actors: [
          { id: "a", role: "候选人", publicGoal: "恢复资格", hiddenGoal: "查明原因", resources: [], constraints: [] },
          { id: "b", role: "守门人", publicGoal: "维持秩序", hiddenGoal: "延迟交接", resources: [], constraints: [] },
        ],
        factions: ["旧议会"], locations: ["架空城"], rules: ["双凭证确认"], triggers: ["封锁"],
        detectedEntities: [],
        industryShift: "能源配给", locationShift: "架空城邦", timeShift: "架空纪年",
      }),
      usage: { promptTokens: 100, completionTokens: 80, totalTokens: 180 },
    });
    const output = await new TianmoFictionalizerLLMAgent({ client, model: "test", projectRoot: process.cwd() }).generate({
      requestKey: "run-1:signal-1", genre: "玄幻", constraints: [], directionSkills: [{ id: "tianmo-xianxia", name: "仙侠", body: "迁移为仙侠秩序。" }], sourceMaterials: ["规则突变"], sourceEventIds: ["event-1"], signal,
    });
    expect(output.usageTokens).toBe(180);
    expect(chat.mock.lastCall![3]).not.toHaveProperty("maxTokens");
    expect(chat).toHaveBeenCalledWith(client, "test", expect.any(Array), expect.objectContaining({
      requestId: "run-1:signal-1",
      retry: true,
      signal,
    }));
    expect(JSON.stringify(chat.mock.calls[0]?.[2])).toContain("tianmo-xianxia");
  });
});
