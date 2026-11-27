import { afterEach, expect, it, vi } from "vitest";
import { classifyZhuqueText, parseZhuqueResponse, probeZhuque, ZhuqueUnavailableError } from "../zhuque.js";

afterEach(() => vi.unstubAllGlobals());

/* 实测响应结构（docs/research/2026-09-22-detection-aware-writing/probe-results.json 节选）。 */
const GATEWAY_RESPONSE = {
  status: "success",
  softmax_confidence: 0.9999,
  ratio_confidence: 1,
  labels_ratio: { "0": 0, "1": 0.288, "2": 0.712 },
  segment_labels: [
    { text: "第一段正文。", label: 1, conf: 0.9989, order: 1, position: [0, 6] },
    { text: "第二段正文。", label: 2, conf: 0.9846, order: 2, position: [6, 6] },
    { text: "第三段正文。", label: 0, conf: 0.96, order: 3, position: [12, 6] },
  ],
  usage: { total_tokens: 18 },
  msg: "",
  makers_models_usage: { total_tokens: 30 },
};

it("解析实测契约：占比、逐段标注与计费 token", () => {
  const parsed = parseZhuqueResponse(GATEWAY_RESPONSE);
  expect(parsed.softmaxConfidence).toBeCloseTo(0.9999);
  expect(parsed.ratioConfidence).toBe(1);
  expect(parsed.labelsRatio).toEqual({ human: 0, ai: 0.288, suspect: 0.712 });
  expect(parsed.segments).toHaveLength(3);
  expect(parsed.segments[0]).toMatchObject({ label: 1, conf: 0.9989, position: [0, 6] });
  // 计费口径是 makers_models_usage.total_tokens，不是 usage.total_tokens。
  expect(parsed.usage).toEqual({ totalTokens: 18, makersTokens: 30 });
});

it("上游违约时明确报错，不静默补默认值", () => {
  expect(() => parseZhuqueResponse({ status: "failed", msg: "text too long" }))
    .toThrow(ZhuqueUnavailableError);
  expect(() => parseZhuqueResponse({ status: "success" }))
    .toThrow(/缺少整体置信度/);
  expect(() => parseZhuqueResponse(null)).toThrow(ZhuqueUnavailableError);
});

it("畸形分段被丢弃，position 越界值按原样保留（由调用侧截断）", () => {
  const parsed = parseZhuqueResponse({
    ...GATEWAY_RESPONSE,
    segment_labels: [
      { text: "正常段。", label: 2, conf: 0.9, order: 1, position: [0, 4] },
      { text: "", label: 1, conf: 0.9, order: 2, position: [4, 4] },
      { text: "缺置信度。", label: 1, order: 3, position: [8, 5] },
      "garbage",
    ],
  });
  expect(parsed.segments).toHaveLength(1);
  expect(parsed.segments[0]?.position).toEqual([0, 4]);
});

it("HTTP 401 给出「密钥无效」的可执行提示", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unauthorized", { status: 401 })));
  const error = await classifyZhuqueText("正文", { apiKey: "bad" }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ZhuqueUnavailableError);
  expect((error as ZhuqueUnavailableError).hint).toContain("API Key 无效");
});

it("探活成功回报计费 token，失败给出原因", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(GATEWAY_RESPONSE)));
  const ok = await probeZhuque({ apiKey: "k" });
  expect(ok).toEqual({ ok: true, tokens: 30 });

  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("quota", { status: 429 })));
  const fail = await probeZhuque({ apiKey: "k" });
  expect(fail).toMatchObject({ ok: false, reason: expect.stringContaining("429") });
  if (!fail.ok) expect(fail.hint).toContain("额度");
});

it("请求体带 is_merge=false，网关地址不带尾部斜杠", async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json(GATEWAY_RESPONSE));
  vi.stubGlobal("fetch", fetchMock);
  await classifyZhuqueText("正文", { gatewayUrl: "https://gw.example.com/", apiKey: "k" });
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("https://gw.example.com/v1/providers/zhuque-text/classify");
  expect(JSON.parse(String(init.body))).toEqual({ text: "正文", is_merge: false });
  expect((init.headers as Record<string, string>).Authorization).toBe("Bearer k");
});
