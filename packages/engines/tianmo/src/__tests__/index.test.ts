import { describe, expect, it } from "vitest";
import {
  CrawleeTrendSource,
  RankingTrendSource,
  RawTrendItemSchema,
  RssHubTrendSource,
  SourceHealthSchema,
  TrendSnapshotSchema,
  TianmoScheduler,
  TianmoService,
  TianmoServiceCheckpointSchema,
  TianmoFictionalizationAttemptSchema,
  TianmoFictionalizer,
  TianmoFictionalizerLLMAgent,
  PrioritizedTrendSource,
  assembleConfiguredTrendSources,
  clusterTrendSignals,
  collectTrendSource,
  collectTrendSources,
  readLatestTrendSnapshot,
  TrendSignalClusterSchema,
  type TrendSource,
} from "../index.js";

describe("Tianmo package-root API", () => {
  it("exports source contracts, implementations, and collectors", () => {
    const source = null as TrendSource | null;
    expect(source).toBeNull();
    expect(CrawleeTrendSource).toBeTypeOf("function");
    expect(RankingTrendSource).toBeTypeOf("function");
    expect(RssHubTrendSource).toBeTypeOf("function");
    expect(PrioritizedTrendSource).toBeTypeOf("function");
    expect(assembleConfiguredTrendSources).toBeTypeOf("function");
    expect(collectTrendSource).toBeTypeOf("function");
    expect(collectTrendSources).toBeTypeOf("function");
    expect(RawTrendItemSchema.safeParse({}).success).toBe(false);
    expect(SourceHealthSchema.safeParse({}).success).toBe(false);
    expect(TrendSnapshotSchema.safeParse({}).success).toBe(false);
    expect(TrendSignalClusterSchema.safeParse({}).success).toBe(false);
  });

  it("exports the durable schedule stack and fictionalization service", () => {
    // 队列存储已迁 Postgres（@skoob/core/db）；引擎只导出端口类型，运行时无值可断言。
    expect(TianmoScheduler).toBeTypeOf("function");
    expect(TianmoService).toBeTypeOf("function");
    expect(readLatestTrendSnapshot).toBeTypeOf("function");
    expect(TianmoServiceCheckpointSchema.safeParse({}).success).toBe(true);
    expect(TianmoFictionalizationAttemptSchema.safeParse({}).success).toBe(false);
    expect(TianmoFictionalizer).toBeTypeOf("function");
    expect(TianmoFictionalizerLLMAgent).toBeTypeOf("function");
    expect(clusterTrendSignals).toBeTypeOf("function");
  });
});
