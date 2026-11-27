import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { generalToolDisplay } from "@skoob/core";
import { NATIVE_SEARCH_PROVIDERS } from "./native-web/config.js";
import { createWebResearchPort, createWebSearchTools } from "./web-search-tools.js";

const mocks = vi.hoisted(() => ({
  getTianmoSettings: vi.fn(),
  runNativeWeb: vi.fn(),
}));

vi.mock("./tianmo-settings.js", () => ({ getTianmoSettings: mocks.getTianmoSettings }));
vi.mock("./native-web/runner.js", () => ({ runNativeWeb: mocks.runNativeWeb }));

const tool = (name: string) => createWebSearchTools().find(item => item.name === name)!;
const source = { title: "资料标题", url: "https://example.com/evidence", snippet: "资料摘要" };
const nativeSearch = {
  content: [{ type: "text" as const, text: "原生搜索内容：资料标题\nhttps://example.com/evidence\n资料摘要" }],
  details: { response: { provider: "public", sources: [source] } },
  requests: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getTianmoSettings.mockResolvedValue({ searchProvider: "public", searchApiKey: "" });
  mocks.runNativeWeb.mockResolvedValue(nativeSearch);
});

afterEach(() => { vi.unstubAllGlobals(); });

it("exposes the configured keyless public transport to Core audits", async () => {
  const port = createWebResearchPort();
  const controller = new AbortController();

  const search = await port.search("audit query", 3, controller.signal);
  const page = await port.read(source.url, 4000, controller.signal);

  expect(mocks.runNativeWeb).toHaveBeenNthCalledWith(1, {
    operation: "search", value: "audit query", count: 3, provider: "public",
  }, controller.signal);
  expect(mocks.runNativeWeb).toHaveBeenNthCalledWith(2, {
    operation: "read", value: source.url, provider: "public",
  }, controller.signal);
  expect(search).toEqual({
    sources: [source],
    receipt: { provider: "public", requests: 1 },
  });
  expect(page).toEqual({ content: nativeSearch.content[0]!.text, requests: 1 });
});

it("preserves an explicitly selected provider and its matching credential", async () => {
  mocks.getTianmoSettings.mockResolvedValue({ searchProvider: "tavily", searchApiKey: "selected-key" });

  await createWebResearchPort().search("q", 3);

  expect(mocks.runNativeWeb).toHaveBeenCalledWith({
    operation: "search", value: "q", count: 3, provider: "tavily", apiKey: "selected-key",
  }, undefined);
});

it("does not replace an unavailable or removed provider with another source", async () => {
  mocks.getTianmoSettings.mockResolvedValue({ searchProvider: "baidu", searchApiKey: "must-not-leak" });

  await expect(createWebResearchPort().search("q", 3)).rejects.toThrow("configured web research source is unavailable");

  expect(mocks.runNativeWeb).not.toHaveBeenCalled();
});

it("does not start research after cancellation", async () => {
  const signal = AbortSignal.abort();

  await expect(createWebResearchPort().search("q", 3, signal)).rejects.toMatchObject({ name: "AbortError" });

  expect(mocks.getTianmoSettings).not.toHaveBeenCalled();
  expect(mocks.runNativeWeb).not.toHaveBeenCalled();
});

it("passes native search content through and projects safe provider and transport counts", async () => {
  const result = await tool("web_search").execute("search", { query: "private-query" });

  expect(mocks.runNativeWeb).toHaveBeenCalledWith({
    operation: "search", value: "private-query", count: 6, provider: "public",
  }, undefined);
  expect(result.content).toEqual(nativeSearch.content);
  expect(result.details).toEqual({ kind: "web_search", status: "completed", resultCount: 1, provider: "public", httpRequests: 1 });
  expect(generalToolDisplay({ name: "web_search", label: "Web Search", args: { query: "private-query" }, stage: "finished", result }))
    .toEqual({ label: "搜索网页", summary: "返回 1 条来源记录 · 来源 public · HTTP 请求 1 次 · 尚未独立核验事实" });
  expect(JSON.stringify(result.details)).not.toContain("example.com");
  expect(JSON.stringify(result.details)).not.toContain("private-query");
});

it.each(NATIVE_SEARCH_PROVIDERS)("preserves native provider %s as its web role selection", async provider => {
  mocks.getTianmoSettings.mockResolvedValue({ searchProvider: provider, searchApiKey: "selected-provider-secret" });

  await tool("web_search").execute("provider", { query: "q", count: 4 });

  expect(mocks.runNativeWeb).toHaveBeenCalledWith({
    operation: "search", value: "q", count: 4, provider, apiKey: "selected-provider-secret",
  }, undefined);
});

it.each(["baidu", "bing", "bocha"])("fails explicitly for removed search provider %s", async provider => {
  mocks.getTianmoSettings.mockResolvedValue({ searchProvider: provider, searchApiKey: "must-not-leak" });

  const result = await tool("web_search").execute("legacy", { query: "q" });

  expect(mocks.runNativeWeb).not.toHaveBeenCalled();
  expect(result.details).toEqual({ kind: "web_search", status: "failed" });
  expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(provider) });
  expect(result.content[0]).toMatchObject({ type: "text", text: expect.not.stringContaining("must-not-leak") });
  expect(generalToolDisplay({ name: "web_search", label: "Web Search", args: {}, stage: "finished", result }).summary)
    .toBe("工具返回失败，已保留失败回执");
});

it("fails on unknown provider instead of selecting another service", async () => {
  mocks.getTianmoSettings.mockResolvedValue({ searchProvider: "custom-provider", searchApiKey: "secret" });

  const result = await tool("web_search").execute("unknown-provider", { query: "q" });

  expect(mocks.runNativeWeb).not.toHaveBeenCalled();
  expect(result.details).toEqual({ kind: "web_search", status: "failed" });
  expect(result.content[0]).toMatchObject({ type: "text", text: expect.not.stringContaining("secret") });
});

it("keeps an empty native search distinct from a failed request", async () => {
  mocks.runNativeWeb.mockResolvedValue({ content: [{ type: "text", text: "没有搜索结果" }],
    details: { response: { provider: "public", sources: [] } }, requests: 1 });

  const result = await tool("web_search").execute("empty", { query: "q" });

  expect(result.content).toEqual([{ type: "text", text: "没有搜索结果" }]);
  expect(result.details).toEqual({ kind: "web_search", status: "completed", resultCount: 0, provider: "public", httpRequests: 1 });
});

it("turns a native credential error into a failed safe receipt", async () => {
  mocks.getTianmoSettings.mockResolvedValue({ searchProvider: "tavily", searchApiKey: "private-key" });
  mocks.runNativeWeb.mockResolvedValue({ content: [{ type: "text", text: "Missing API key private-key at /tmp/private" }],
    details: { response: { provider: "none", sources: [] }, error: "Missing API key private-key at /tmp/private" }, requests: 0 });

  const result = await tool("web_search").execute("missing-key", { query: "q" });

  expect(result.details).toEqual({ kind: "web_search", status: "failed" });
  expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("配置") });
  expect(JSON.stringify(result)).not.toContain("private-key");
  expect(JSON.stringify(result)).not.toContain("/tmp/private");
});

it("clamps finite search counts to native tool bounds", async () => {
  await tool("web_search").execute("low", { query: "q", count: -5 });
  await tool("web_search").execute("high", { query: "q", count: 100 });
  await tool("web_search").execute("fraction", { query: "q", count: 2.8 });

  expect(mocks.runNativeWeb.mock.calls.map(([request]) => request.count)).toEqual([1, 10, 2]);
});

it("rejects non-finite counts and empty queries without starting native work", async () => {
  const invalidCount = await tool("web_search").execute("count", { query: "q", count: Number.NaN });
  const emptyQuery = await tool("web_search").execute("query", { query: "  " });

  expect(invalidCount.details).toMatchObject({ status: "failed" });
  expect(emptyQuery.details).toMatchObject({ status: "failed" });
  expect(mocks.runNativeWeb).not.toHaveBeenCalled();
});

it("does not expose native thrown errors or selected API keys", async () => {
  mocks.getTianmoSettings.mockResolvedValue({ searchProvider: "tavily", searchApiKey: "private-key" });
  mocks.runNativeWeb.mockRejectedValue(new Error("request failed for private-key in /tmp/private"));

  const result = await tool("web_search").execute("failure", { query: "q" });

  expect(result.details).toEqual({ kind: "web_search", status: "failed" });
  expect(JSON.stringify(result)).not.toContain("private-key");
  expect(JSON.stringify(result)).not.toContain("/tmp/private");
});

it("returns native page text and markdown intact with only a safe length summary", async () => {
  const text = "# Manual\n\nEvidence body\n\n[Source](https://example.com/source)";
  mocks.runNativeWeb.mockResolvedValue({ content: [{ type: "text", text }],
    details: { kind: "url", finalUrl: "https://example.com/manual?private=value", method: "GET", truncated: false }, requests: 1 });

  const result = await tool("fetch_url").execute("page", { url: "https://example.com/manual?private=value" });

  expect(mocks.runNativeWeb).toHaveBeenCalledWith({ operation: "read", value: "https://example.com/manual?private=value", provider: "public" }, undefined);
  expect(result.content).toEqual([{ type: "text", text }]);
  expect(result.details).toEqual({ kind: "web_page", status: "completed", returnedChars: text.length });
  expect(JSON.stringify(result.details)).not.toContain("example.com");
  expect(generalToolDisplay({ name: "fetch_url", label: "Fetch Web Page", args: {}, stage: "finished", result }))
    .toEqual({ label: "读取网页", summary: `返回 ${text.length} 字符网页内容 · 尚未独立核验事实` });
  expect(mocks.getTianmoSettings).not.toHaveBeenCalled();
});

it("does not pass search credentials to page reads", async () => {
  mocks.getTianmoSettings.mockResolvedValue({ searchProvider: "tavily", searchApiKey: "private-key" });

  await tool("fetch_url").execute("page", { url: "https://example.com" });

  expect(mocks.runNativeWeb).toHaveBeenCalledWith({ operation: "read", value: "https://example.com", provider: "public" }, undefined);
  expect(JSON.stringify(mocks.runNativeWeb.mock.calls)).not.toContain("private-key");
  expect(mocks.getTianmoSettings).not.toHaveBeenCalled();
});

it.each(["file:///private", "https://", "not a URL"])("rejects invalid page URL %s before native work", async url => {
  const result = await tool("fetch_url").execute("invalid", { url });

  expect(result.details).toMatchObject({ kind: "web_page", status: "failed" });
  expect(mocks.runNativeWeb).not.toHaveBeenCalled();
});

it("reports native URL read method failed as failure, even without details.error", async () => {
  mocks.runNativeWeb.mockResolvedValueOnce({ content: [{ type: "text", text: "URL failed" }],
    details: { kind: "url", method: "failed", notes: ["Failed to fetch URL"] }, requests: 3 });
  const result = await tool("fetch_url").execute("failed", { url: "https://example.com" });
  expect(result.details).toEqual({ kind: "web_page", status: "failed" });
});

it.each([["429 rate limit private-key", "请求限额"], ["Request timed out private-key", "超时"],
  ["401 unauthorized private-key", "拒绝访问"], ["credentials not found private-key", "授权或配置"]])(
  "preserves safe native error category for %s", async (error, expected) => {
    mocks.runNativeWeb.mockResolvedValueOnce({ content: [], details: { error }, requests: 1 });
    const result = await tool("web_search").execute("error", { query: "q" });
    expect(JSON.stringify(result.content)).toContain(expected);
    expect(JSON.stringify(result)).not.toContain("private-key");
  });

it.each(["web_search", "fetch_url"])("does not start %s after cancellation", async name => {
  await expect(tool(name).execute("cancel", { query: "q", url: "https://example.com" }, AbortSignal.abort()))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(mocks.runNativeWeb).not.toHaveBeenCalled();
});

it.each(["web_search", "fetch_url"])("propagates %s cancellation and rejects a late native success", async name => {
  const controller = new AbortController();
  mocks.runNativeWeb.mockImplementationOnce(async (_request: unknown, signal?: AbortSignal) => {
    controller.abort();
    expect(signal?.aborted).toBe(true);
    return { content: [{ type: "text", text: "late success" }], details: {}, requests: 1 };
  });

  await expect(tool(name).execute("late", { query: "q", url: "https://example.com" }, controller.signal))
    .rejects.toMatchObject({ name: "AbortError" });
});


it("retains only known native usage and auth fields in search receipts", async () => {
  mocks.runNativeWeb.mockResolvedValue({ ...nativeSearch, details: { response: {
    provider: "parallel", sources: [source], authMode: "keyless", model: "private-model",
    requestId: "private-request", usage: { searchRequests: 1, totalTokens: 12, inputTokens: -1,
      outputTokens: Number.NaN, secret: "private-key" },
  } } });
  const result = await tool("web_search").execute("usage", { query: "q" });
  expect(result.details).toEqual({ kind: "web_search", status: "completed", resultCount: 1,
    provider: "parallel", httpRequests: 1, authMode: "keyless", usage: { searchRequests: 1, totalTokens: 12 } });
  expect(JSON.stringify(result.details)).not.toContain("private");
});
