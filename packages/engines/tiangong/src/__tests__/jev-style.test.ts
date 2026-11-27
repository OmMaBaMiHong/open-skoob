import { describe, expect, it, vi } from "vitest";
import { diagnoseJevStyle, JEV_STYLE_MODEL } from "../jev-style.js";

const answers = (value = 0.9) => Object.fromEntries(
  ["emotion_restatement", "generic_moral", "redundant_paraphrase"].map(id => [id, { type: "noul", noul: value }]),
);
const response = (value = 0.9) => new Response(JSON.stringify({
  model: JEV_STYLE_MODEL, answers: answers(value), usage: { input_tokens: 100, output_tokens: 63 },
}));

describe("Jev semantic style diagnosis", () => {
  it("does not call upstream without a key, even if explicitly requested", async () => {
    const fetcher = vi.fn();
    const result = await diagnoseJevStyle("中文正文", { apiKey: "", fetch: fetcher });
    expect(fetcher).not.toHaveBeenCalled();
    expect(result.status).toBe("unconfigured");
    expect(result.findings).toEqual([]);
  });

  it("sends the complete chapter and all three questions in exactly one request", async () => {
    const content = "甲😀".repeat(1000);
    const fetcher = vi.fn(async () => response());
    const result = await diagnoseJevStyle(content, { apiKey: "secret", fetch: fetcher });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "complete", usage: { inputTokens: 100, outputTokens: 63 } });
    expect(result.findings).toHaveLength(3);
    // 整章判断没有句子证据，所以结论里不该出现 matchedText/position 这种定位字段——
    // 编一个「命中位置是整章」的 span 会让前端把整章刷成高亮。
    expect(result.findings[0]).toEqual({
      dimension: "emotion_restatement", name: "情绪重复解释",
      description: "本章可能存在情绪重复解释", suggestion: expect.any(String),
    });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(init.redirect).toBe("error");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe(JEV_STYLE_MODEL);
    expect(body.state.passage).toBe(content);
    expect(Object.keys(body.questions)).toHaveLength(3);
    expect(result).not.toHaveProperty("aiProbability");
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("reports failure without paid retries or exposing upstream text", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response("private upstream details", { status: 429 }));
    const result = await diagnoseJevStyle("正文", { apiKey: "secret", fetch: fetcher });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "failed", errorCode: "upstream_429", findings: [] });
    expect(JSON.stringify(result)).not.toContain("private upstream");
  });

  it.each([NaN, 1.2, -0.1, "0.9", null])("rejects malformed judgments %s without inventing zeros", async value => {
    const data = { model: JEV_STYLE_MODEL, answers: answers(), usage: { input_tokens: 100, output_tokens: 63 } };
    data.answers.generic_moral.noul = value as number;
    const result = await diagnoseJevStyle("正文", { apiKey: "secret", fetch: async () => new Response(JSON.stringify(data)) });
    expect(result.status).toBe("failed");
    expect(result.findings).toEqual([]);
  });

  it("rejects missing answers and unexpected model revisions", async () => {
    for (const data of [{ model: JEV_STYLE_MODEL, answers: {} }, { model: "jev-latest", answers: answers() }]) {
      const result = await diagnoseJevStyle("正文", { apiKey: "secret", fetch: async () => new Response(JSON.stringify(data)) });
      expect(result.status).toBe("failed");
    }
  });

  it("preserves unknown usage instead of treating it as a free call", async () => {
    const result = await diagnoseJevStyle("正文", { apiKey: "secret", fetch: async () => new Response(JSON.stringify({ model: JEV_STYLE_MODEL, answers: answers() })) });
    expect(result.status).toBe("complete");
    expect(result.usage).toBeNull();
  });

  it("stops before sending when canceled", async () => {
    const abort = new AbortController(); abort.abort();
    const fetcher = vi.fn();
    const result = await diagnoseJevStyle("甲".repeat(3000), { apiKey: "secret", fetch: fetcher, signal: abort.signal });
    expect(fetcher).not.toHaveBeenCalled();
    expect(result.status).toBe("failed");
    expect(result.findings).toEqual([]);
  });

  it("does not turn uncertain or low judgments into writing defects", async () => {
    for (const value of [0.05, 0.5]) {
      const result = await diagnoseJevStyle("正文", { apiKey: "secret", fetch: async () => response(value) });
      expect(result.status).toBe("complete");
      expect(result.findings).toEqual([]);
    }
  });
});
