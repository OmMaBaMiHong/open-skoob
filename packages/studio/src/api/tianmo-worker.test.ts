import { describe, expect, it } from "vitest";
import {
  TianmoFictionalizer,
  TianmoScheduler,
  TianmoService,
  type FictionalizationDraft,
  type TianmoFictionalizerAgent,
} from "@skoob/tianmo";
import { FakeScheduleStore } from "../../../engines/tianmo/src/__tests__/helpers/fake-schedule-store.js";
import { TianmoWorker } from "./tianmo-worker.js";

describe("Tianmo worker", () => {
  it("starts every claimed run before one long run can consume another run's lease", async () => {
    const started: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const worker = new TianmoWorker({
      store: {
        async readRun() { return undefined; },
        async failRun() {},
        async ownsActiveLease() { return false; },
        async renewLease() { return true; },
      },
      scheduler: {
        async claimRetryableRuns() { return []; },
        async enqueueDueRuns() {
          return [
            { schedule: { id: "first" }, runId: "run-first" },
            { schedule: { id: "second" }, runId: "run-second" },
          ];
        },
      },
      service: {
        async execute(input) {
          started.push(input.runId);
          if (input.runId === "run-first") await firstBlocked;
        },
      },
      ownerId: "worker",
      leaseMs: 1_000,
      pollIntervalMs: 10_000,
      async resolveRunInput() {
        return { genre: "玄幻", constraints: [], protectedTerms: [], maxTokens: 500, maxDurationMs: 10_000 };
      },
    });

    /* 要验的是**两个都开跑了**，而不是第一个跑完才轮到第二个 —— 所以等到
       两个都出现（或超时），别去数微任务：抢占现在要走网络，中间隔几个 await，
       数微任务的写法一改实现就假失败。 */
    const ticking = worker.tick();
    const deadline = Date.now() + 1_000;
    while (started.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
    expect(started).toEqual(["run-first", "run-second"]);
    releaseFirst?.();
    await ticking;
  });

  it("uses the durable retry ledger instead of losing a failed timer tick", async () => {
    const now = new Date("2026-07-25T02:00:00.000Z");
    let sourceCalls = 0;
    const source = {
      id: "fixture",
      async fetch() {
        sourceCalls += 1;
        if (sourceCalls === 1) throw new Error("temporary upstream outage");
        return [{ id: "event", sourceId: "fixture", sourceUrl: "https://fixture.example/event", title: "规则突变", summary: "资格冲突", capturedAt: now.toISOString(), contentSha256: "a".repeat(64) }];
      },
    };
    const agent: TianmoFictionalizerAgent = {
      async generate() {
        return {
          kind: "story",
          titleCandidates: ["资格之城", "凭证纪元", "封锁秩序"],
          synopsis: "架空城的资格规则突然改变引发的博弈。",
          premise: "架空城的资格规则突然改变。",
          incitingIncident: "凭证失效。",
          actors: [
            { id: "a", role: "候选人", publicGoal: "恢复资格", hiddenGoal: "查明原因", resources: [], constraints: [] },
            { id: "b", role: "守门人", publicGoal: "维持秩序", hiddenGoal: "延迟交接", resources: [], constraints: [] },
          ],
          factions: ["旧议会"], locations: ["架空城"], rules: ["双凭证确认"], triggers: ["封锁"],
          detectedEntities: [],
          industryShift: "能源配给", locationShift: "架空城邦", timeShift: "架空纪年", usageTokens: 50,
        } as unknown as FictionalizationDraft;
      },
    };
    {
      const store = new FakeScheduleStore(() => now);
      const schedule = { id: "daily", enabled: true, timezone: "UTC", cron: "0 2 * * *", sourceIds: [source.id], maxItemsPerRun: 10, maxSeedsPerRun: 1, nextRunAt: now.toISOString(), maxAttempts: 2, retryBackoffMs: 0 } as const;
      store.upsertSchedule(schedule);
      const scheduler = new TianmoScheduler({ now: () => now });
      const service = new TianmoService({ store, sources: new Map([[source.id, source]]), fictionalizer: new TianmoFictionalizer(agent) });
      const errors: string[] = [];
      const worker = new TianmoWorker({
        store, scheduler, service, ownerId: "worker", leaseMs: 1_000, pollIntervalMs: 10_000,
        async resolveRunInput() { return { genre: "玄幻", constraints: [], protectedTerms: [], maxTokens: 500, maxDurationMs: 10_000 }; },
        onError(error) { errors.push(error.message); },
      });
      await worker.tick();
      expect(errors).toEqual([expect.stringContaining("no successful")]);
      await worker.tick();
      expect(sourceCalls).toBe(2);
      const completed = await store.enqueueRun(schedule.id, schedule.nextRunAt);
      expect(completed.status).toBe("succeeded");
    }
  });

});
