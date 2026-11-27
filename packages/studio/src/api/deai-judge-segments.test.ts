import { expect, it, vi } from "vitest";
const calls = vi.hoisted(() => ({ chat: vi.fn() }));
vi.mock("@skoob/core", async importOriginal => ({
  ...await importOriginal<typeof import("@skoob/core")>(),
  diagnoseJevStyle: vi.fn().mockResolvedValue({ status: "unconfigured", issues: [], usage: null }),
  loadProjectConfig: vi.fn().mockResolvedValue({ llm: { baseUrl: "http://model.test/v1", model: "reviewer-x" } }),
  resolveOverrideConfig: vi.fn().mockReturnValue({ model: "reviewer-x", config: {} }),
  resolveUserModels: vi.fn().mockResolvedValue({ serviceKey: "gaotk", defaultModel: "default-model" }),
  createLLMClient: vi.fn().mockReturnValue({}),
  chatCompletion: calls.chat,
}));
vi.mock("@skoob/core/db", async original => ({ ...await original<typeof import("@skoob/core/db")>(),
  readDeaiScorer: async () => null }));
vi.mock("./credential-adapter.js", () => ({ currentUserServiceKeys: async () => ({ gaotk: "user-key" }) }));
import { createDeAiRoutes, partitionSegmentsForJudge } from "./deai-routes.js";

function judgeJson(prob: number) {
  return { content: JSON.stringify({
    aiProbability: prob, confidence: "medium", summary: "AI 模式密集", patternDensityPerK: 6,
    evidence: [{ quote: "山", pattern: "翻案腔", category: "句式", severity: "high", direction: "ai" }],
  }) };
}

async function runVerdict(content: string) {
  const app = createDeAiRoutes({ projectRoot: "/tmp", accessCheck: async () => null });
  return (await app.request("/api/v1/deai/verdict", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content, layers: ["judge"] }) })).json();
}

it("scores every segment with the judge so no character stays unknown", async () => {
  calls.chat.mockReset().mockResolvedValue(judgeJson(0.8));
  const result = await runVerdict("山".repeat(3000));
  // 3000 字 → 3 段（1200/1200/600），每段都有审校师结论
  expect(result.segments).toHaveLength(3);
  expect(result.segments.every((s: { verdictBand: string }) => s.verdictBand === "suspect")).toBe(true);
  expect(result.segments.every((s: { judgeProbability: number }) => s.judgeProbability === 0.8)).toBe(true);
  expect(result.segments.every((s: { bandSource: string }) => s.bandSource === "judge")).toBe(true);
  expect(result.ratios).toEqual({ human: 0, suspect: 1, ai: 0, unknown: 0 });
  expect(result.reportVersion).toBe("full-text-v3");
  expect(result.verdict).toMatchObject({ aigcValue: 0.8, band: "suspect" });
  // 唯一到场信号拿满实际权重（满分 1 = 100 分）
  expect(result.verdict.signals.find((s: { id: string }) => s.id === "judge")).toMatchObject({ effectiveWeight: 1, value: 0.8 });
  expect(result.judge).toMatchObject({ aiProbability: 0.8, confidence: "medium", model: "reviewer-x" });
  // 段数 ≤ 上限时一段一组：3 段 = 3 次审校师调用
  expect(calls.chat).toHaveBeenCalledTimes(3);
});

it("caps judge calls at six groups for very long texts and still judges every segment", async () => {
  calls.chat.mockReset().mockResolvedValue(judgeJson(0.6));
  const result = await runVerdict("山".repeat(9600));
  expect(calls.chat).toHaveBeenCalledTimes(6);
  expect(result.segments).toHaveLength(8);
  expect(result.segments.every((s: { verdictBand: string }) => s.verdictBand === "suspect")).toBe(true);
  expect(result.ratios.unknown).toBe(0);
});

it("partitions on segment boundaries without dropping or duplicating characters", () => {
  const segs = Array.from({ length: 8 }, (_, i) => ({ start: i * 1200, end: (i + 1) * 1200 }));
  const groups = partitionSegmentsForJudge(segs, 6);
  expect(groups.length).toBeLessThanOrEqual(6);
  expect(groups.reduce((sum, g) => sum + g.reduce((a, s) => a + s.end - s.start, 0), 0)).toBe(9600);
  const flat = groups.flat();
  expect(flat[0]!.start).toBe(0);
  expect(flat.at(-1)!.end).toBe(9600);
  for (let i = 1; i < flat.length; i += 1) expect(flat[i]!.start).toBe(flat[i - 1]!.end);
});
