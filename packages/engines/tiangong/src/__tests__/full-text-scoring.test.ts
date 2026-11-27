import { afterEach, expect, it, vi } from "vitest";
import { parseTokenScores, scoreText, validateScoringCoverage } from "../perplexity-scorer.js";
import { splitDetectionText } from "../segments.js";
import { computePerplexityFeatures, scorePerplexity, type PerplexityCalibration } from "../perplexity.js";
vi.mock("../utils/proxy-fetch.js", () => ({ fetchWithProxy: (...args: unknown[]) => fetch(...args as Parameters<typeof fetch>) }));
afterEach(() => vi.unstubAllGlobals());
const coverage = { inputTokens: 3001, scoredTokens: 3000, expectedScoredTokens: 3000, coverage: 1,
  windowCount: 4, modelId: "m", modelRevision: "fixed", featureVersion: "full-token-v2", contextWindow: 1024, stride: 768 };
it("requires exact full-token counts; absent legacy evidence remains unverified", () => {
  expect(validateScoringCoverage(coverage, 3000, "m")).toEqual(coverage);
  expect(validateScoringCoverage(undefined, 2047, "m")).toBeNull();
  expect(() => validateScoringCoverage({ ...coverage, scoredTokens: 2047, coverage: 2047 / 3000 }, 2047, "m")).toThrow(/覆盖/);
  expect(() => validateScoringCoverage(coverage, 2999, "m")).toThrow(/覆盖/);
});
it("rejects missing interior positions and positive log probabilities", () => {
  for (const value of [null, NaN, 0.1]) expect(() => parseTokenScores({ tokens: ["a", "b", "c"], token_logprobs: [null, value, -1] }, null)).toThrow();
  expect(parseTokenScores(null, [null, { "2": { logprob: -1, rank: 1 } }])).toEqual([]);
});
it("uses exact ranks when decoded top-k byte tokens collide", () => {
  expect(parseTokenScores({ tokens: ["a", "�"], token_logprobs: [null, -8], token_ranks: [null, 1200], top_logprobs: [null, { "�": -1 }] }, null)[0]?.rank).toBe(1200);
});
it("keeps 3000 Unicode characters and every suffix in nonoverlapping segments", () => {
  const text = "𠮷甲\n".repeat(1000);
  const parts = splitDetectionText(text);
  expect(parts.map(p => p.text).join("")).toBe(text);
  expect(parts.at(-1)?.end).toBe(3000);
  expect(parts.every((p, i) => p.start === (parts[i - 1]?.end ?? 0))).toBe(true);
  expect(splitDetectionText("甲".repeat(1250))).toHaveLength(1);
});
it("includes residual tokens in window features", () => {
  const base = Array.from({ length: 64 }, () => ({ token: "甲", logprob: -1, rank: 1 }));
  expect(computePerplexityFeatures([...base, { token: "尾", logprob: -8, rank: 200 }]).maxWindowPerplexity)
    .toBeGreaterThan(computePerplexityFeatures(base).maxWindowPerplexity);
});
it("invalidates legacy 60 human / 2 AI fits and missing scorer bindings", () => {
  const fields = { meanLogprob: 1, logprobStd: 1, windowPerplexityStd: 1, top1Rate: 1, meanLogRank: 1 };
  const fit: PerplexityCalibration = { modelId: "m", featureMean: fields, featureStd: fields, intercept: 0, weights: fields,
    provenance: { humanSamples: 60, aiSamples: 2, humanCorpus: ["h"], aiCorpus: ["a"], accuracy: 1, auc: 1, fittedAt: "old" } };
  const features = computePerplexityFeatures(Array.from({ length: 300 }, () => ({ token: "甲", logprob: -1, rank: 1 })));
  expect(scorePerplexity(features, fit, "m")).toMatchObject({ aiProbability: null, lowConfidence: true, calibrationMismatch: true });
});
it("keeps request timeout active until the response body finishes", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => ({ ok: true, json: () => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new Error("body aborted")), { once: true });
  }) })));
  await expect(scoreText("正文", { model: "m", baseUrl: "http://localhost/v1", timeoutMs: 20 })).rejects.toThrow(/请求超时/);
});
