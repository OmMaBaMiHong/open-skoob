import { afterEach, expect, it, vi } from "vitest";
import { scoreTokens, probeScorer } from "../perplexity-scorer.js";
vi.mock("../utils/proxy-fetch.js", () => ({ fetchWithProxy: (...args: unknown[]) => fetch(...args as Parameters<typeof fetch>) }));
afterEach(() => vi.unstubAllGlobals());
it("explains a stopped scoring endpoint instead of hiding the connection cause", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed", { cause: Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" }) })));
  const result = await probeScorer({ baseUrl: "http://127.0.0.1:8129/v1", model: "qwen" });
  expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("连接被拒绝") });
  if (!result.ok) expect(result.reason).toContain("127.0.0.1:8129");
});
it("keeps credentials out of the connection diagnostic", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } })));
  try { await scoreTokens("测试文本", { baseUrl: "http://alice:secret@localhost:8129/v1?key=secret", model: "qwen", apiKey: "secret" }); }
  catch (error) { expect(String(error)).not.toContain("secret"); }
});
