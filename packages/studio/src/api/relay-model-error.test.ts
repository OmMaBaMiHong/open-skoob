import { describe, expect, it } from "vitest";
import { relayModelError } from "./relay-model-error.js";

describe("relay error reasons", () => {
  it.each([
    ["DAILY_LIMIT_EXCEEDED", "日"], ["WEEKLY_LIMIT_EXCEEDED", "周"], ["MONTHLY_LIMIT_EXCEEDED", "月"],
  ])("explains the specific subscription window %s inside an escaped relay message", (reason, period) => {
    const error = relayModelError(429, JSON.stringify({ code: "USAGE_LIMIT_EXCEEDED", message: `error: code=429 reason="${reason}" metadata=map[]` }));
    expect(error).toEqual({ code: "USAGE_LIMIT_EXCEEDED", message: `套餐${period}额度已用完。` });
  });
  it("preserves nested errors and does not label a free key as a paid group", () => {
    expect(relayModelError(403, JSON.stringify({ error: { code: "INSUFFICIENT_BALANCE", message: "Insufficient account balance" } })))
      .toEqual({ code: "INSUFFICIENT_BALANCE", message: "余额不足。" });
  });
  it("distinguishes key quota from subscription quota", () => {
    expect(relayModelError(429, JSON.stringify({ code: "API_KEY_QUOTA_EXHAUSTED" })).message).toBe("Key 额度已用完。");
  });
  it("preserves unknown relay details and does not misreport every 429 as an exhausted subscription", () => {
    const error = relayModelError(429, JSON.stringify({ code: "CONCURRENCY_LIMIT_EXCEEDED", message: "Concurrency limit exceeded for user" }));
    expect(error.code).toBe("CONCURRENCY_LIMIT_EXCEEDED");
    expect(error.message).toContain("Concurrency limit exceeded for user");
    expect(error.message).not.toContain("额度");
  });
  it("reports the HTTP failure for non-JSON responses without exposing an HTML error document", () => {
    const error = relayModelError(502, "<html>Bad Gateway</html>");
    expect(error.code).toBe("RELAY_HTTP_502"); expect(error.message).toContain("502");
    expect(error.message).not.toContain("<html>");
  });
});
