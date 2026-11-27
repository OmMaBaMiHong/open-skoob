import { afterEach, expect, it, vi } from "vitest";
import { creditSeller, debitBuyer, resetGatewayBalanceCacheForTests, quotePredefinedReward, payPredefinedReward } from "./sub2api-balance.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetGatewayBalanceCacheForTests();
});

it("uses the existing admin integration key and admin recharge config without a password login", async () => {
  vi.stubEnv("SKOOB_SUB2API_ADMIN_API_KEY", "admin-test-only");
  vi.stubEnv("SKOOB_SUB2API_ADMIN_EMAIL", "");
  vi.stubEnv("SKOOB_SUB2API_ADMIN_PASSWORD", "");
  vi.stubEnv("SKOOB_SUB2API_URL", "https://example.invalid");
  vi.stubEnv("SKOOB_DECON_DRYRUN", "0");
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    expect(headers.get("x-api-key")).toBe("admin-test-only");
    expect(headers.has("Authorization")).toBe(false);
    expect(url).not.toContain("/auth/login");
    if (url.endsWith("/admin/payment/config")) return Response.json({ code: 0, data: { balance_recharge_multiplier: 0.14 } });
    if (url.endsWith("/balance")) return Response.json({ code: 0 });
    const body = JSON.parse(String(init.body));
    expect(headers.get("Idempotency-Key")).toBe(body.code);
    return Response.json({ code: 0, data: { redeem_code: { status: "used", used_by: body.user_id, value: body.value, type: body.type } } });
  });
  vi.stubGlobal("fetch", fetcher);
  const quote = await quotePredefinedReward(1);
  expect(quote.amount).toBe(0.14);
  await payPredefinedReward({ ...quote, userId: "12", code: "key-reward" });
  expect((await creditSeller("12", 0.14, "test", "key-credit")).ok).toBe(true);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
  await expect(quotePredefinedReward(1)).rejects.toThrow("读取失败");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("sends the persisted trade key to the current sub2api balance contract", async () => {
  vi.stubEnv("SKOOB_SUB2API_ADMIN_EMAIL", "test@example.invalid");
  vi.stubEnv("SKOOB_SUB2API_ADMIN_PASSWORD", "test-only");
  vi.stubEnv("SKOOB_SUB2API_URL", "https://example.invalid");
  vi.stubEnv("SKOOB_DECON_DRYRUN", "0");
  const requests: Array<{ url: string; key: string | null; operation: string }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/auth/login")) return Response.json({ code: 0, data: { access_token: "test-token" } });
    const body = JSON.parse(String(init.body)) as { operation: string };
    requests.push({ url, key: new Headers(init.headers).get("Idempotency-Key"), operation: body.operation });
    return Response.json({ code: 0 });
  }));

  expect((await debitBuyer("12", 2, "trade:one", "one:debit")).ok).toBe(true);
  expect((await debitBuyer("12", 2, "trade:one", "one:debit")).ok).toBe(true);
  expect((await creditSeller("12", 2, "trade:one refund", "one:refund")).ok).toBe(true);
  expect(requests).toEqual([
    { url: "https://example.invalid/api/v1/admin/users/12/balance", key: "one:debit", operation: "subtract" },
    { url: "https://example.invalid/api/v1/admin/users/12/balance", key: "one:debit", operation: "subtract" },
    { url: "https://example.invalid/api/v1/admin/users/12/balance", key: "one:refund", operation: "add" },
  ]);
});

it("retries only unsupported adjustment type with the same key", async () => {
  vi.stubEnv("SKOOB_SUB2API_ADMIN_EMAIL", "test@example.invalid");
  vi.stubEnv("SKOOB_SUB2API_ADMIN_PASSWORD", "test-only");
  vi.stubEnv("SKOOB_SUB2API_URL", "https://example.invalid");
  vi.stubEnv("SKOOB_DECON_DRYRUN", "0");
  const attempts: Array<{ type: string; key: string | null }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/auth/login")) return Response.json({ code: 0, data: { access_token: "test-token" } });
    const body = JSON.parse(String(init.body)) as { adjustment_type: string };
    attempts.push({ type: body.adjustment_type, key: new Headers(init.headers).get("Idempotency-Key") });
    return body.adjustment_type === "decon_reuse"
      ? Response.json({ message: "AdjustmentType failed on oneof" }, { status: 400 })
      : Response.json({ code: 0 });
  }));
  expect((await debitBuyer("12", 2, "trade:two", "two:debit")).ok).toBe(true);
  expect(attempts).toEqual([
    { type: "decon_reuse", key: "two:debit" },
    { type: "admin_balance", key: "two:debit" },
  ]);
});


it("converts the five-yuan reward using checkout settings and requires a matching durable redeem receipt", async () => {
  vi.stubEnv("SKOOB_SUB2API_ADMIN_EMAIL", "test@example.invalid");
  vi.stubEnv("SKOOB_SUB2API_ADMIN_PASSWORD", "test-only");
  vi.stubEnv("SKOOB_SUB2API_URL", "https://example.invalid");
  vi.stubEnv("SKOOB_DECON_DRYRUN", "0");
  const requests: Array<Record<string, unknown>> = [];
  const codes = new Set<string>(); let credits = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/auth/login")) return Response.json({ code: 0, data: { access_token: "test-token" } });
    if (url.endsWith("/checkout-info")) return Response.json({ code: 0, data: { balance_recharge_multiplier: 0.14 } });
    const body = JSON.parse(String(init.body)); requests.push(body);
    expect(new Headers(init.headers).get("Idempotency-Key")).toBe(body.code);
    if (!codes.has(body.code)) { codes.add(body.code); credits++; }
    return Response.json({ code: 0, data: { redeem_code: { status: "used", used_by: body.user_id, value: body.value, type: body.type } } });
  }));
  const quote = await quotePredefinedReward(); expect(quote.amount).toBe(0.7);
  expect((await quotePredefinedReward(1)).amount).toBe(0.14);
  const input = { ...quote, userId: "12", code: "fixed-test-code" };
  await payPredefinedReward(input); await payPredefinedReward(input);
  expect(credits).toBe(1); expect(requests[0]).toEqual(requests[1]);
  expect(requests[0]).toMatchObject({ type: "template_upload", value: 0.7, user_id: 12 });
  await expect(payPredefinedReward({ ...input, origin: "https://another.invalid" })).rejects.toThrow("配置不一致");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ code: 0, data: { redeem_code: { status: "used", used_by: 13, value: 0.7, type: "template_upload" } } })));
  await expect(payPredefinedReward(input)).rejects.toThrow("未确认");
  vi.stubEnv("SKOOB_DECON_DRYRUN", "1");
  await expect(quotePredefinedReward()).rejects.toThrow("演练");
  await expect(payPredefinedReward(input)).rejects.toThrow("演练");
});
