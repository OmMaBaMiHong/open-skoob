import { beforeEach, expect, it, vi } from "vitest";
const calls = vi.hoisted(() => ({ diagnose: vi.fn(), styleKey: vi.fn() }));
vi.mock("@skoob/core", async original => ({ ...await original<typeof import("@skoob/core")>(), diagnoseJevStyle: calls.diagnose }));
// 密钥是平台配置（deai_scorer 单例），不是本机环境变量——测试跟着打桩库读。
vi.mock("@skoob/core/db", async original => ({ ...await original<typeof import("@skoob/core/db")>(), readDeaiStyleApiKey: calls.styleKey }));
vi.mock("./auth-context.js", async original => ({ ...await original<typeof import("./auth-context.js")>(), identityOf: async () => ({ loggedIn: false }) }));
import { createDeAiRoutes } from "./deai-routes.js";
import { diagnoseJevStyle, JEV_STYLE_MODEL } from "../../../engines/tiangong/src/jev-style.js";

const finding = { dimension: "generic_moral", name: "空泛升华", description: "本章可能存在空泛升华", suggestion: "用具体后果代替通用道理。" };
beforeEach(() => { calls.diagnose.mockReset().mockResolvedValue({ status: "complete", findings: [finding], usage: null }); calls.styleKey.mockReset().mockResolvedValue(undefined); });
const body = (layers?: string[]) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "正文", layers }) });
const app = (member = true) => createDeAiRoutes({ projectRoot: "/tmp", accessCheck: async c => member ? null : c.json({ error: "MEMBERSHIP_REQUIRED" }, 403) });

// 整章结论单独成节：它没有句子定位，混进逐句命中列表会让前端把整章刷成高亮，
// 也会让一条「可能存在」把 passed 打成 false、把命中数推高，新旧留档从此不可比。
it("reports the chapter diagnosis in its own section without touching the rule-hit list", async () => {
  const baseline = await (await app().request("/api/v1/deai/verdict", body(["surface"]))).json();
  expect(calls.diagnose).not.toHaveBeenCalled();
  const response = await app().request("/api/v1/deai/verdict", body());
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(calls.diagnose).toHaveBeenCalledTimes(1);
  expect(result.styleCheck.findings).toEqual([finding]);
  expect(result.detection.issues).toEqual(baseline.detection.issues);
  expect(result.detection.summary).toEqual(baseline.detection.summary);
  expect(result.detection.passed).toBe(baseline.detection.passed);
  expect(result).not.toHaveProperty("semantic");
});
it("blocks configured denials before any paid diagnosis", async () => {
  const response = await app(false).request("/api/v1/deai/verdict", body());
  expect(response.status).toBe(403);
  expect(calls.diagnose).not.toHaveBeenCalled();
});
it("passes only the platform credential and cancellation signal to the engine", async () => {
  calls.styleKey.mockResolvedValue("platform-only-key");
  const response = await app().request("/api/v1/deai/verdict", body());
  expect(calls.diagnose).toHaveBeenCalledWith("正文", { apiKey: "platform-only-key", signal: expect.any(AbortSignal) });
  expect(await response.text()).not.toContain("platform-only-key");
});

it("still returns the other layers when the platform key cannot be read", async () => {
  calls.styleKey.mockRejectedValue(new Error("database unavailable"));
  const response = await app().request("/api/v1/deai/verdict", body());
  expect(response.status).toBe(200);
  expect(calls.diagnose).toHaveBeenCalledWith("正文", { apiKey: undefined, signal: expect.any(AbortSignal) });
});
it("keeps existing results and reports incomplete checking if Jev fails", async () => {
  calls.diagnose.mockResolvedValue({ status: "failed", findings: [], usage: null });
  const response = await app().request("/api/v1/deai/verdict", body());
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result.verdict.warnings).toContain("部分文风检查暂未完成，以下为已完成的检测结果。");
  expect(result.styleCheck.findings).toEqual([]);
});

it("passes a whole chapter through the real adapter once and returns its findings", async () => {
  calls.diagnose.mockImplementation(diagnoseJevStyle);
  calls.styleKey.mockResolvedValue("test-key");
  const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
    model: JEV_STYLE_MODEL,
    answers: { emotion_restatement: { type: "noul", noul: 0.05 }, generic_moral: { type: "noul", noul: 0.95 }, redundant_paraphrase: { type: "noul", noul: 0.05 } },
    usage: { input_tokens: 2500, output_tokens: 63 },
  })));
  try {
    const content = "他关上门，回头看了一眼。".repeat(170);
    const response = await app().request("/api/v1/deai/verdict", {
      ...body(), body: JSON.stringify({ content }),
    });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body)).state.passage).toBe(content);
    expect(result.styleCheck.findings).toMatchObject([{ dimension: "generic_moral", name: "空泛升华" }]);
    expect(result.detection.issues.some((item: { ruleId: string }) => item.ruleId.startsWith("jev-"))).toBe(false);
  } finally { fetcher.mockRestore(); }
});

// 用户硬要求：文风检查的额度耗尽不能影响服务。这里走真实适配器 + 真实 429，
// 断言整条检测仍然 200、其余层结果照常、只多一条提示。
it("keeps the whole detection working when the style-check quota is exhausted", async () => {
  calls.diagnose.mockImplementation(diagnoseJevStyle);
  calls.styleKey.mockResolvedValue("exhausted-key");
  const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify({ error: "insufficient_quota" }), { status: 429 }),
  );
  try {
    const baseline = await (await app().request("/api/v1/deai/verdict", body(["surface"]))).json();
    const response = await app().request("/api/v1/deai/verdict", body());
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.styleCheck).toMatchObject({ status: "failed", errorCode: "upstream_429", findings: [] });
    // 其余层一字不少，命中统计不受影响。
    expect(result.detection.summary).toEqual(baseline.detection.summary);
    expect(result.detection.passed).toBe(baseline.detection.passed);
    expect(result.verdict.warnings).toContain("部分文风检查暂未完成，以下为已完成的检测结果。");
  } finally { fetcher.mockRestore(); }
});
