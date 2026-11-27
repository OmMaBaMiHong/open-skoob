import { describe, expect, it } from "vitest";
import {
  parseAlgorithmConfig,
  mergeAlgorithmConfig,
  simulationEnabled,
  serializeAlgorithmConfig,
  type AlgorithmConfigFile,
} from "./algorithm-config.js";

describe("algorithm-config(三块算法 truth 文件)", () => {
  it("preserves cast through platform merging and lets an empty book cast select everyone", () => {
    const base = { platforms: [], cast: ["平台角色"], stages: [{ stage: "outline", platform: "twitter", rounds: 4 }] };
    expect(mergeAlgorithmConfig(base, { platforms: [], cast: ["主角"] })?.cast).toEqual(["主角"]);
    expect(mergeAlgorithmConfig(base, { platforms: [] })?.cast).toEqual(["平台角色"]);
    expect(mergeAlgorithmConfig(base, { platforms: [], cast: [] })?.cast).toEqual([]);
  });

  it("applies the master switch to every stage and preserves it through parsing and merging", () => {
    const off = parseAlgorithmConfig(JSON.stringify({ platforms: [], enabled: false, stages: [{ stage: "simulate", enabled: true }] }));
    expect(mergeAlgorithmConfig({ platforms: [], enabled: true }, off)?.enabled).toBe(false);
    for (const stage of [undefined, "worldview", "outline", "chapterPlan", "volume", "chapterWrite", "simulate"]) {
      expect(simulationEnabled(off, stage)).toBe(false);
    }
    expect(simulationEnabled(null)).toBe(true);
    const stageOnly = { platforms: [], stages: [{ stage: "outline", platform: "twitter", enabled: false }] };
    expect(simulationEnabled(stageOnly, "outline")).toBe(false);
    expect(simulationEnabled(stageOnly, "simulate")).toBe(true);
  });

  it("honors the legacy all-stages-off switch for foundation and local simulations", () => {
    const legacy = { platforms: [], stages: ["worldview", "outline", "chapterPlan", "volume", "chapterWrite"].map(stage => ({ stage, platform: "twitter", enabled: false })) };
    expect(simulationEnabled(legacy)).toBe(false);
    expect(simulationEnabled(legacy, "simulate")).toBe(false);
    expect(simulationEnabled({ ...legacy, enabled: true })).toBe(true);
  });

  it("序列化→解析 round-trip 保持平台权重与金融参数", () => {
    const config: AlgorithmConfigFile = {
      platforms: [
        { name: "twitter", recency: 0.5, popularity: 0.3, relevance: 0.2, viral_threshold: 8, echo_chamber_strength: 0.4 },
      ],
      market: {
        enabled: true,
        initialPoolSize: 2000,
        interestRate: 0.05,
        meanReversion: 0.02,
        maxPosition: 600,
        drainCap: 400,
        spreadBudget: 150,
      },
    };
    const parsed = parseAlgorithmConfig(serializeAlgorithmConfig(config));
    expect(parsed).toEqual(config);
  });

  it("容忍空平台列表与缺省 market", () => {
    const parsed = parseAlgorithmConfig(serializeAlgorithmConfig({ platforms: [] }));
    expect(parsed?.platforms).toEqual([]);
    expect(parsed?.market).toBeUndefined();
  });

  it("非法 JSON → null", () => {
    expect(parseAlgorithmConfig("not json")).toBeNull();
  });
});
