import { describeModelError, modelErrorMessage, relayModelError } from "../llm/model-error.js";
import { expect, it } from "vitest";

// 2026-10-19 老板裁决：错误原样透出，禁止翻译/改写/兜底套话。
// modelErrorMessage 现在是纯透传：上游说了什么，用户就看到什么。
it.each([
  [{ error: { code: "INSUFFICIENT_BALANCE", message: "insufficient balance" } }, '{"error":{"code":"INSUFFICIENT_BALANCE","message":"insufficient balance"}}'],
  [{ code: "USAGE_LIMIT_EXCEEDED", message: 'reason="MONTHLY_LIMIT_EXCEEDED"' }, '{"code":"USAGE_LIMIT_EXCEEDED","message":"reason=\\"MONTHLY_LIMIT_EXCEEDED\\""}'],
  ["当前 Key 所属订阅套餐的月额度已用完。", "当前 Key 所属订阅套餐的月额度已用完。"],
  [new Error('429 {"error":{"code":"DAILY_LIMIT_EXCEEDED"}}'), '429 {"error":{"code":"DAILY_LIMIT_EXCEEDED"}}'],
  ["API 返回 429 (请求过多)。请稍后重试，或检查 API 配额。", "API 返回 429 (请求过多)。请稍后重试，或检查 API 配额。"],
  [new Error("DNS lookup failed"), "DNS lookup failed"],
])("passes errors through verbatim", (error, message) => {
  expect(modelErrorMessage(error)).toBe(message);
});
it("does not invent a balance failure from a generic 429 or an old list of possible causes", () => {
  expect(describeModelError(new Error("429 rate limit exceeded"))).toBeNull();
  expect(describeModelError("可能原因：API Key 无效；账户余额不足")).toBeNull();
});
it("relay errors keep a readable envelope for the 401/403/429 HTTP path", () => {
  const relayed = relayModelError(429, JSON.stringify({ code: "USAGE_LIMIT_EXCEEDED", message: 'reason="MONTHLY_LIMIT_EXCEEDED"' }));
  expect(relayed.code).toBe("USAGE_LIMIT_EXCEEDED");
  expect(relayed.message).toContain("429");
});
