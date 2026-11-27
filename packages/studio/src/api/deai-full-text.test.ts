import { beforeEach, expect, it, vi } from "vitest";
const calls = vi.hoisted(() => ({ scoreText: vi.fn() }));
vi.mock("@skoob/core", async original => ({ ...await original<typeof import("@skoob/core")>(), scoreText: calls.scoreText }));
vi.mock("@skoob/core/db", async original => ({ ...await original<typeof import("@skoob/core/db")>(),
  readDeaiScorer: async () => ({ baseUrl: "http://local/v1", model: "m", calibration: null }) }));
import { createDeAiRoutes } from "./deai-routes.js";
const scored = () => ({ tokens: Array.from({ length: 200 }, () => ({ token: "甲", logprob: -1, rank: 1 })),
  coverage: { inputTokens: 201, scoredTokens: 200, expectedScoredTokens: 200, coverage: 1, windowCount: 1,
    modelId: "m", modelRevision: "fixed", featureVersion: "full-token-v2", contextWindow: 1024, stride: 768 } });
beforeEach(() => { calls.scoreText.mockReset().mockImplementation(async () => scored()); });
async function request(path = "verdict") {
  const app = createDeAiRoutes({ projectRoot: "/tmp", accessCheck: async () => null });
  return (await app.request(`/api/v1/deai/${path}`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: "甲".repeat(2999) + "尾", layers: ["perplexity"] }) })).json();
}
it("scores the entire chapter exactly once and keeps uncalibrated characters unknown", async () => {
  const result = await request();
  expect(calls.scoreText.mock.calls.map(call => call[0]).join("")).toBe("甲".repeat(2999) + "尾");
  expect(result.coverage).toMatchObject({ status: "complete", totalChars: 3000, analyzedChars: 3000, ratio: 1, scoredTokens: 600 });
  expect(result.coverage.calibrationSha256).toBeNull();
  expect(result.ratios).toEqual({ human: 0, suspect: 0, ai: 0, unknown: 1 });
  expect(result.verdict).toMatchObject({ aigcValue: null, confidence: "low" });
  expect(result.segments.at(-1).text).toContain("尾");
  expect(result.segments.every((segment: { features: { tokenCount: number } }) => segment.features.tokenCount === 200)).toBe(true);
});
it("retains successful segments and failed characters in the full-document denominator", async () => {
  calls.scoreText.mockResolvedValueOnce(scored()).mockRejectedValueOnce(new Error("model busy"));
  const result = await request();
  expect(result.coverage).toMatchObject({ status: "partial", totalChars: 3000, analyzedChars: 1800, ratio: 0.6 });
  expect(result.segments[1]).toMatchObject({ status: "failed", aiProbability: null, note: expect.stringContaining("model busy") });
  expect(result.ratios.unknown).toBe(1);
});
it("the dedicated perplexity endpoint also covers all segments", async () => {
  const result = await request("perplexity");
  expect(result.coverage.status).toBe("complete");
  expect(result.segments).toHaveLength(3);
  expect(calls.scoreText).toHaveBeenCalledTimes(3);
});
it("rejects oversized JSON before parsing or calling a model", async () => {
  const app = createDeAiRoutes({ projectRoot: "/tmp", accessCheck: async () => null });
  const response = await app.request("/api/v1/deai/verdict", { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: "正文", layers: ["perplexity"], padding: "x".repeat(512_001) }) });
  expect(response.status).toBe(413);
  expect(calls.scoreText).not.toHaveBeenCalled();
});
