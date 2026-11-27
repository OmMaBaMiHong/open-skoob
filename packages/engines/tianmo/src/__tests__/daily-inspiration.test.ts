import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TrendSnapshot } from "../model.js";
import { clusterTrendSignals } from "../signal-cluster.js";
import { TianmoFictionalizer, type FictionalizationDraft, type TianmoFictionalizerAgent } from "../fictionalizer.js";
import { TianmoService, TianmoServiceCheckpointSchema } from "../service.js";
import { readLatestTrendSnapshot, TianmoSnapshotUnavailableError } from "../service.js";
import { FakeScheduleStore } from "./helpers/fake-schedule-store.js";

const sha = (value: string): string => value.repeat(64).slice(0, 64);

describe("Tianmo daily inspiration clustering", () => {
  it("rejects duplicate fictionalization attempts in a checkpoint", () => {
    expect(TianmoServiceCheckpointSchema.safeParse({
      fictionalizationAttempts: [
        { clusterId: "cluster-1", requestKey: "run:cluster-1", idempotency: "none", status: "started" },
        { clusterId: "cluster-1", requestKey: "run:cluster-2", idempotency: "none", status: "started" },
      ],
    }).success).toBe(false);
    expect(TianmoServiceCheckpointSchema.safeParse({
      fictionalizationAttempts: [
        { clusterId: "cluster-1", requestKey: "run:shared", idempotency: "none", status: "started" },
        { clusterId: "cluster-2", requestKey: "run:shared", idempotency: "none", status: "started" },
      ],
    }).success).toBe(false);
  });

  it("reads the latest successful snapshot with an explicit freshness boundary", async () => {
    {
      const store = new FakeScheduleStore(() => new Date("2026-07-25T03:00:00.000Z"));
      const schedule = { id: "daily", enabled: true, timezone: "UTC", cron: "0 2 * * *", sourceIds: ["fixture"], maxItemsPerRun: 10, maxSeedsPerRun: 1, nextRunAt: "2026-07-25T02:00:00.000Z" } as const;
      store.upsertSchedule(schedule);
      const run = await store.enqueueRun(schedule.id, schedule.nextRunAt);
      expect(await store.claimRun(run.id, "worker", 1_000_000)).toBe(true);
      const current: TrendSnapshot = {
        id: "latest", scheduledAt: schedule.nextRunAt, coverage: 1,
        sourceHealth: [{ sourceId: "fixture", status: "healthy", latencyMs: 1, consecutiveFailures: 0 }],
        items: [{ id: "event", sourceId: "fixture", sourceUrl: "https://fixture.example/event", title: "热榜", summary: "变化", capturedAt: schedule.nextRunAt, contentSha256: "a".repeat(64) }],
      };
      await store.completeRun(run.id, "worker", "succeeded", { stage: "completed", snapshot: current, clusters: [], seeds: [], usedTokens: 0, budgetExhausted: false });

      expect(await readLatestTrendSnapshot(store, { now: new Date("2026-07-25T03:00:00.000Z"), maxAgeMs: 7_200_000 })).toEqual(current);
      await expect(readLatestTrendSnapshot(store, { now: new Date("2026-07-26T03:00:00.000Z"), maxAgeMs: 7_200_000 }))
        .rejects.toThrow(TianmoSnapshotUnavailableError);
    }
  });

  it("clusters cross-source variants and scores only evidence-backed deltas", () => {
    const previous: TrendSnapshot = {
      id: "previous",
      scheduledAt: "2026-07-24T02:00:00.000Z",
      coverage: 1,
      sourceHealth: [{ sourceId: "a", status: "healthy", latencyMs: 1, consecutiveFailures: 0 }],
      items: [{
        id: "a-old",
        sourceId: "a",
        sourceUrl: "https://a.example/1",
        title: "宗门继承权争夺升级",
        summary: "",
        capturedAt: "2026-07-24T02:00:00.000Z",
        publishedAt: "2026-07-24T01:00:00.000Z",
        rank: 12,
        heat: 100,
        contentSha256: sha("a"),
      }],
    };
    const snapshot: TrendSnapshot = {
      id: "current",
      scheduledAt: "2026-07-25T02:00:00.000Z",
      coverage: 1,
      sourceHealth: [
        { sourceId: "a", status: "healthy", latencyMs: 1, consecutiveFailures: 0 },
        { sourceId: "b", status: "healthy", latencyMs: 1, consecutiveFailures: 0 },
      ],
      items: [
        { id: "a-new", sourceId: "a", sourceUrl: "https://a.example/1", title: "宗门继承权争夺升级", summary: "长老会突然改规则", capturedAt: "2026-07-25T02:00:00.000Z", publishedAt: "2026-07-25T01:00:00.000Z", rank: 3, heat: 400, contentSha256: sha("b") },
        { id: "b-new", sourceId: "b", sourceUrl: "https://b.example/9", title: "宗门继承权之争升级", summary: "继承人遭遇规则突变", capturedAt: "2026-07-25T02:00:00.000Z", publishedAt: "2026-07-25T00:30:00.000Z", rank: 2, heat: 500, contentSha256: sha("c") },
        { id: "other", sourceId: "a", sourceUrl: "https://a.example/2", title: "现代都市日常", summary: "平静的一天", capturedAt: "2026-07-25T02:00:00.000Z", rank: 20, heat: 20, contentSha256: sha("d") },
      ],
    };

    const clusters = clusterTrendSignals({ snapshot, previousSnapshots: [previous] });
    expect(clusters).toHaveLength(2);
    expect(clusters[0]?.itemIds).toEqual(expect.arrayContaining(["a-new", "b-new"]));
    expect(clusters[0]?.score.crossSourceSpread).toBe(1);
    expect(clusters[0]?.score.rankMomentum).toBeGreaterThan(0);
    expect(clusters[0]?.score.engagementGrowth).toBeGreaterThan(0);
    expect(clusters[0]?.score.total).toBeGreaterThan(clusters[1]!.score.total);
  });

  it("resumes from persisted collection and seed checkpoints without repeating completed clusters", async () => {
    const root = await mkdtemp(join(tmpdir(), "tianmo-service-"));
    const dbPath = join(root, "tianmo.db");
    let now = new Date("2026-07-25T02:00:00.000Z");
    let sourceCalls = 0;
    let agentCalls = 0;
    const source = {
      id: "fixture",
      async fetch() {
        sourceCalls += 1;
        return [
          { id: "one", sourceId: "fixture", sourceUrl: "https://fixture.example/one", title: "宗门规则突变", summary: "继承冲突", capturedAt: now.toISOString(), contentSha256: sha("e") },
          { id: "two", sourceId: "fixture", sourceUrl: "https://fixture.example/two", title: "都市平静日常", summary: "普通一天", capturedAt: now.toISOString(), contentSha256: sha("f") },
        ];
      },
    };
    const draft: FictionalizationDraft = {
      premise: "架空城邦的规则变化引发资格争夺。",
      titleCandidates: ["规则之城", "资格凭证", "封锁纪元"],
      synopsis: "架空城邦的规则突变引发资格争夺。",
      kind: "story",
      incitingIncident: "凭证失效。",
      actors: [
        { id: "a", role: "候选人", publicGoal: "恢复资格", hiddenGoal: "寻找真相", resources: [], constraints: [] },
        { id: "b", role: "守门人", publicGoal: "维持秩序", hiddenGoal: "延迟交接", resources: [], constraints: [] },
      ],
      factions: ["旧议会"], locations: ["架空城"], rules: ["双凭证确认"], triggers: ["封锁"],
      detectedEntities: [],
      industryShift: "能源配给", locationShift: "架空城邦", timeShift: "架空纪年", usageTokens: 100,
    };
    const firstAgent: TianmoFictionalizerAgent = {
      async generate(request) {
        expect(request).not.toHaveProperty("maxOutputTokens");
        agentCalls += 1;
        if (agentCalls === 2) throw new Error("simulated process exit before second result");
        return request.sourceMaterials[0]?.includes("宗门") ? {
          ...draft,
          detectedEntities: [{
            kind: "organization",
            name: "宗门",
            mentions: [{ sourceEventId: request.sourceEventIds[0]!, excerpt: "宗门规则突变" }],
          }],
        } : draft;
      },
    };
    try {
      const schedule = { id: "daily", enabled: true, timezone: "UTC", cron: "0 2 * * *", sourceIds: ["fixture"], maxItemsPerRun: 10, maxSeedsPerRun: 2, nextRunAt: now.toISOString() } as const;
      /* 「进程重启」在这里体现为**换一个 worker 接手同一份存储**：
         要验的是检查点留住了、租约过期后别人能接着跑，不是 SQLite 重开文件。 */
      const firstStore = new FakeScheduleStore(() => now);
      firstStore.upsertSchedule(schedule);
      const run = await firstStore.enqueueRun(schedule.id, schedule.nextRunAt);
      expect(await firstStore.claimRun(run.id, "worker-a", 1_000)).toBe(true);
      const firstService = new TianmoService({ store: firstStore, sources: new Map([[source.id, source]]), fictionalizer: new TianmoFictionalizer(firstAgent) });
      await expect(firstService.execute({ runId: run.id, ownerId: "worker-a", schedule, genre: "玄幻", constraints: [], protectedTerms: [], maxTokens: 1_000, maxDurationMs: 10_000, signal: new AbortController().signal }))
        .rejects.toThrow(/simulated process exit/);
      expect((await firstStore.readRun(run.id))?.checkpoint).toMatchObject({ stage: "fictionalizing", seeds: [expect.any(Object)] });
      expect((await firstStore.readRun(run.id))?.checkpoint).toMatchObject({ seeds: [{ entityAnalysis: {
        status: "pending",
        detectedEntities: [{ name: "宗门", evidence: [{ sourceEventId: "one", sourceUrl: "https://fixture.example/one", excerpt: "宗门规则突变" }] }],
      } }] });

      now = new Date("2026-07-25T02:00:02.000Z");
      const secondStore = firstStore;
      expect(await secondStore.claimRun(run.id, "worker-b", 1_000)).toBe(true);
      const secondAgent: TianmoFictionalizerAgent = {
        async generate() { agentCalls += 1; return draft; },
      };
      const result = await new TianmoService({ store: secondStore, sources: new Map([[source.id, source]]), fictionalizer: new TianmoFictionalizer(secondAgent) })
        .execute({ runId: run.id, ownerId: "worker-b", schedule, genre: "玄幻", constraints: [], protectedTerms: [], maxTokens: 1_000, maxDurationMs: 10_000, signal: new AbortController().signal });
      expect(result.seeds).toHaveLength(2);
      expect(sourceCalls).toBe(1);
      expect(agentCalls).toBe(3);
      expect(result.seeds.find((seed) => seed.entityAnalysis.detectedEntities.length > 0)?.entityAnalysis.detectedEntities[0]?.name).toBe("宗门");
      expect((await secondStore.readRun(run.id))?.status).toBe("succeeded");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
