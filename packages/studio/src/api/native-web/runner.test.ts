import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runNativeWeb } from "./runner.js";
import type { WebHttpResponse } from "./protocol.js";
vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]) }));
beforeEach(() => {
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) vi.stubEnv(key, "");
});
afterEach(() => vi.unstubAllEnvs());

const response = (url: string, body: string, contentType = "text/html"): WebHttpResponse => ({
  url, status: 200, headers: { "content-type": contentType }, body: Buffer.from(body).toString("base64"),
});
describe("Skoob in-process native web tools", () => {
  it("runs the upstream search parser and returns its complete sources without a model or old search", async () => {
    const transport = vi.fn(async (request) => response(request.url,
      '<div class="result"><a class="result__a" href="https://example.com/evidence">原生证据</a><div class="result__snippet">完整原生解析结果</div></div>'));
    const result = await runNativeWeb({ operation: "search", value: "证据", count: 1, provider: "duckduckgo" }, undefined, transport);
    expect(result.details.response).toMatchObject({ provider: "duckduckgo", sources: [{ title: "原生证据", url: "https://example.com/evidence" }] });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("完整原生解析结果") });
    expect(transport).toHaveBeenCalled(); expect(result.requests).toBe(transport.mock.calls.length);
  }, 20000);
  it("runs native URL Read and preserves source URL and markdown instead of old Cheerio extraction", async () => {
    const text = "A linked working tree shares repository objects. ".repeat(10);
    const transport = vi.fn(async request => response(request.url, `<html><body><main><h1>Git worktree</h1><p>${text}</p><a href="https://git-scm.com/docs/git-worktree">Manual</a></main></body></html>`));
    const result = await runNativeWeb({ operation: "read", value: "https://docs.example.com/manual", provider: "public" }, undefined, transport);
    expect(result.details).toMatchObject({ kind: "url", finalUrl: "https://docs.example.com/manual" });
    expect(JSON.stringify(result.content)).toContain("linked working tree");
    expect(JSON.stringify(result.content)).toContain("https://git-scm.com/docs/git-worktree");
  }, 20000);
  it("propagates cancellation to active host network requests and exits the native process", async () => {
    const controller = new AbortController();
    let interrupted = false;
    const transport = vi.fn(async (_request, signal: AbortSignal) => {
      setTimeout(() => controller.abort(), 20);
      return await new Promise<WebHttpResponse>((_resolve, reject) => signal.addEventListener("abort", () => {
        interrupted = true; reject(new Error("cancelled"));
      }, { once: true }));
    });
    await expect(runNativeWeb({ operation: "search", value: "cancel", provider: "duckduckgo" }, controller.signal, transport)).rejects.toMatchObject({ name: "AbortError" });
    expect(interrupted).toBe(true);
  }, 20000);
  it("returns promptly when an active host transport ignores cancellation", async () => {
    const controller = new AbortController();
    let interrupted = false;
    const transport = vi.fn((_request, signal: AbortSignal) => {
      setTimeout(() => controller.abort(), 20);
      signal.addEventListener("abort", () => { interrupted = true; }, { once: true });
      return new Promise<WebHttpResponse>(() => undefined);
    });
    const startedAt = Date.now();
    await expect(runNativeWeb({ operation: "search", value: "cancel", provider: "duckduckgo" }, controller.signal, transport))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(interrupted).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  }, 20000);
  it("returns promptly when an injected browser renderer ignores cancellation", async () => {
    const controller = new AbortController();
    const blocked = { ...response("https://www.google.com/search?q=story", "unusual traffic"), status: 429 };
    const transport = vi.fn(async () => blocked);
    const browser = vi.fn(() => new Promise<never>(() => undefined));
    setTimeout(() => controller.abort(), 20);
    await expect(runNativeWeb({ operation: "search", value: "story", provider: "google" }, controller.signal, transport, browser))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(browser).toHaveBeenCalledOnce();
  }, 20000);
  it("fails a missing native provider credential explicitly without substituting old search", async () => {
    const transport = vi.fn();
    const result = await runNativeWeb({ operation: "search", value: "q", provider: "tavily" }, undefined, transport);
    expect(result.details.error).toMatch(/unavailable|credential|key/i);
    expect(transport).not.toHaveBeenCalled();
  }, 20000);
  it("rejects native file reads before process or network execution", async () => {
    const transport = vi.fn();
    await expect(runNativeWeb({ operation: "read", value: "file:///etc/passwd", provider: "public" }, undefined, transport)).rejects.toThrow(/HTTP/);
    expect(transport).not.toHaveBeenCalled();
  });
  it("does not execute model-backed search before its billing integration", async () => {
    const transport = vi.fn();
    await expect(runNativeWeb({ operation: "search", value: "q", provider: "perplexity", apiKey: "fixture" }, undefined, transport))
      .rejects.toThrow(/provider/i);
    expect(transport).not.toHaveBeenCalled();
  });
  it("rejects private initial read targets before native remote renderers can receive them", async () => {
    const transport = vi.fn();
    await expect(runNativeWeb({ operation: "read", value: "http://127.0.0.1/private", provider: "public" }, undefined, transport)).rejects.toThrow(/not allowed/);
    expect(transport).not.toHaveBeenCalled();
  });
  it.each(["ollama", "kimi"])("binds %s search credentials to its native credential identity", async provider => {
    const transport = vi.fn(async request => {
      expect(request.headers.authorization).toBe("Bearer private-fixture-key");
      return response(request.url, JSON.stringify({ [provider === "kimi" ? "search_results" : "results"]:
        [{ title: "Evidence", url: "https://example.com", content: "Verified fact" }] }), "application/json");
    });
    const result = await runNativeWeb({ operation: "search", value: "evidence", provider, apiKey: "private-fixture-key" }, undefined, transport);
    expect(result.details.error).toBeUndefined();
    expect(result.details.response).toMatchObject({ provider, sources: [{ title: "Evidence" }] });
    expect(transport).toHaveBeenCalledOnce();
  }, 20000);
});
