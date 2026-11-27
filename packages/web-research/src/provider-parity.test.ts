import { describe, expect, it, vi } from "vitest";
import { searchWeb } from "./search.js";
import { WEB_SEARCH_PROVIDERS, type WebFetch, type WebResearchPorts } from "./types.js";

// Contract fixtures transcribed from the pinned vendor/oh-my-pi
// packages/coding-agent/src/web/search/providers/{provider}.ts, plus web/kagi.ts
// and web/parallel.ts. These deliberately retain each provider's wire vocabulary.
const query = "story craft";
const key = "fixture-secret-do-not-publish";
const url = "https://example.org/story";
const date = "2026-09-01";
const signal = () => new AbortController().signal;
const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
type Wire = { url: URL; init: RequestInit; headers: Headers; body: Record<string, unknown> };
function harness(reply: (wire: Wire, index: number) => Response = () => json({ results: [] })) {
  const calls: Wire[] = [];
  const fetch: WebFetch = async (input, init = {}) => {
    const wire: Wire = { url: new URL(String(input)), init, headers: new Headers(init.headers),
      body: typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : {} };
    calls.push(wire);
    return reply(wire, calls.length - 1);
  };
  return { calls, ports: { fetch, signal: signal(), searxngEndpoint: "https://searx.example.org" } satisfies WebResearchPorts };
}

const apiFixtures = [
  { provider: "brave", endpoint: "https://api.search.brave.com/res/v1/web/search", method: "GET", header: "X-Subscription-Token", auth: key,
    params: { q: query, count: "2", extra_snippets: "true", text_decorations: "false", safesearch: "moderate" },
    payload: { web: { results: [{ title: "A <b>story</b>", url, description: "First <b>fact</b>", extra_snippets: ["Second fact"], age: date }] } },
    source: { title: "A story", url, snippet: "First fact\nSecond fact", publishedDate: date }, empty: { web: { results: [] } } },
  { provider: "tavily", endpoint: "https://api.tavily.com/search", method: "POST", header: "Authorization", auth: `Bearer ${key}`,
    body: { query, search_depth: "basic", max_results: 2, include_answer: "advanced", include_raw_content: false },
    payload: { answer: "Answer", request_id: "tavily-id", results: [{ title: "Story", url, content: "Evidence", published_date: date }] },
    source: { title: "Story", url, snippet: "Evidence", publishedDate: date }, empty: { results: [] } },
  { provider: "exa", endpoint: "https://api.exa.ai/search", method: "POST", header: "x-api-key", auth: key,
    body: { query, numResults: 2, type: "auto", contents: { summary: { query } } },
    payload: { requestId: "exa-id", results: [{ title: "Story", url, summary: "Evidence", text: "Full text is only a fallback", publishedDate: date, author: "Writer" }] },
    source: { title: "Story", url, snippet: "Evidence", publishedDate: date, author: "Writer" }, empty: { results: [] } },
  { provider: "jina", endpoint: "https://s.jina.ai/story%20craft", method: "GET", header: "Authorization", auth: `Bearer ${key}`, params: { count: "2" },
    payload: { code: 200, data: [{ title: "Story", url, description: "Evidence" }] },
    source: { title: "Story", url, snippet: "Evidence" }, empty: { code: 200, data: [] } },
  { provider: "kagi", endpoint: "https://kagi.com/api/v1/search", method: "POST", header: "Authorization", auth: `Bot ${key}`,
    body: { query, workflow: "search", limit: 2 },
    payload: { meta: { trace: "kagi-id" }, data: { search: [{ title: "Story", url, snippet: "Evidence", time: date }] } },
    source: { title: "Story", url, snippet: "Evidence", publishedDate: date }, empty: { data: { search: [] } } },
  { provider: "firecrawl", endpoint: "https://api.firecrawl.dev/v1/search", method: "POST", header: "Authorization", auth: `Bearer ${key}`,
    body: { query, limit: 2, sources: [{ type: "web" }] },
    payload: { success: true, data: { web: [{ title: "Story", url, markdown: "Evidence" }] } },
    source: { title: "Story", url, snippet: "Evidence" }, empty: { success: true, data: { web: [] } } },
  { provider: "parallel", endpoint: "https://api.parallel.ai/v1beta/search", method: "POST", header: "x-api-key", auth: key,
    body: { objective: query, search_queries: [query], mode: "fast", excerpts: { max_chars_per_result: 10_000 } },
    payload: { search_id: "parallel-id", results: [{ title: "Story", url, excerpts: ["First fact", "Second fact"], publish_date: date }] },
    source: { title: "Story", url, snippet: "First fact\n\nSecond fact", publishedDate: date }, empty: { search_id: "empty", results: [] } },
  { provider: "kimi", endpoint: "https://api.kimi.com/coding/v1/search", method: "POST", header: "Authorization", auth: `Bearer ${key}`,
    body: { text_query: query, limit: 2, enable_page_crawling: false, timeout_seconds: 30 },
    payload: { search_results: [{ title: "Story", url, content: "Evidence", date, site_name: "Writer" }] },
    source: { title: "Story", url, snippet: "Evidence", publishedDate: date, author: "Writer" }, empty: { search_results: [] } },
  { provider: "tinyfish", endpoint: "https://api.search.tinyfish.ai/", method: "GET", header: "X-API-Key", auth: key, params: { query, num_results: "2" },
    payload: { total_results: 1, page: 1, results: [{ url, snippet: "Evidence", site_name: "Writer" }] },
    source: { title: "Writer", url, snippet: "Evidence", author: "Writer" }, empty: { total_results: 0, results: [] } },
  { provider: "synthetic", endpoint: "https://api.synthetic.new/v2/search", method: "POST", header: "Authorization", auth: `Bearer ${key}`,
    body: { query }, payload: { results: [{ title: "Story", url, text: "Evidence", published: date }] },
    source: { title: "Story", url, snippet: "Evidence", publishedDate: date }, empty: { results: [] } },
  { provider: "ollama", endpoint: "https://ollama.com/api/web_search", method: "POST", header: "Authorization", auth: `Bearer ${key}`,
    body: { query, max_results: 2 }, payload: { results: [{ title: "Story", url, content: "Evidence" }] },
    source: { title: "Story", url, snippet: "Evidence" }, empty: { results: [] } },
  { provider: "searxng", endpoint: "https://searx.example.org/search", method: "GET", header: "Authorization", auth: `Bearer ${key}`, params: { q: query, format: "json", pageno: "1" },
    payload: { results: [{ title: "Story", url, content: "Evidence", published_date: date }] },
    source: { title: "Story", url, snippet: "Evidence", publishedDate: date }, empty: { results: [] } },
];

describe("pinned provider HTTP contracts", () => {
  for (const fixture of apiFixtures) {
    it(`${fixture.provider}: request transport and actual response fields`, async () => {
      const h = harness(() => json(fixture.payload));
      const result = await searchWeb({ provider: fixture.provider, query, count: 2, apiKey: key }, h.ports);
      expect(h.calls).toHaveLength(1);
      const wire = h.calls[0]!;
      expect(wire.url.origin + wire.url.pathname).toBe(fixture.endpoint);
      expect(wire.init.method ?? "GET").toBe(fixture.method);
      expect(wire.headers.get(fixture.header)).toBe(fixture.auth);
      if (fixture.body) expect(wire.body).toEqual(fixture.body);
      if (fixture.params) for (const [name, value] of Object.entries(fixture.params)) expect(wire.url.searchParams.get(name)).toBe(value);
      if (fixture.provider === "jina") {
        expect(wire.headers.get("X-Respond-With")).toBe("no-content");
        expect(wire.headers.get("X-Retain-Images")).toBe("none");
      }
      if (fixture.provider === "parallel") expect(wire.headers.get("parallel-beta")).toBe("search-extract-2025-10-10");
      expect(result.provider).toBe(fixture.provider);
      expect(result.sources).toHaveLength(1);
      expect(result.sources[0]).toMatchObject(fixture.source);
      if (["tavily", "exa", "parallel", "kagi"].includes(fixture.provider)) expect(result.requestId).toBe(`${fixture.provider}-id`);
      expect(JSON.stringify(result)).not.toContain(key);
    });
    it(`${fixture.provider}: valid empty response is not a schema failure`, async () => {
      const h = harness(() => json(fixture.empty));
      expect((await searchWeb({ provider: fixture.provider, query, count: 2, apiKey: key }, h.ports)).sources).toEqual([]);
    });
  }
  it.each(["brave", "tavily", "jina", "kagi", "zai", "kimi", "tinyfish", "synthetic", "ollama"])("%s rejects missing credentials before transport", async provider => {
    const h = harness();
    await expect(searchWeb({ provider, query }, h.ports)).rejects.toThrow(/credential/i);
    expect(h.calls).toEqual([]);
  });
  it.each(["firecrawl", "searxng"])("%s retains upstream keyless mode", async provider => {
    const h = harness(() => json(provider === "firecrawl" ? { success: true, data: [] } : { results: [] }));
    expect((await searchWeb({ provider, query }, h.ports)).sources).toEqual([]);
    expect(h.calls[0]!.headers.has("Authorization")).toBe(false);
  });
  it("Jina accepts its bare-array response, including an empty array", async () => {
    for (const payload of [[{ url, title: "Story", content: "Evidence" }], []]) {
      const h = harness(() => json(payload));
      const result = await searchWeb({ provider: "jina", query, apiKey: key }, h.ports);
      expect(result.sources).toHaveLength(payload.length);
      if (payload.length) expect(result.sources[0]).toMatchObject({ url, snippet: "Evidence" });
    }
  });
  it("Kagi preserves all result buckets, related questions and direct answer", async () => {
    const h = harness(() => json({ meta: { trace: "trace" }, data: {
      search: [{ url, title: "Web" }], video: [{ url: `${url}/video`, title: "Video" }],
      news: [{ url: `${url}/news`, title: "News" }], infobox: [{ url: `${url}/info`, title: "Info" }],
      adjacent_question: [{ props: { question: "Why?" } }], related_search: [{ props: { query: "How?" } }],
      direct_answer: [{ snippet: "Because" }],
    } }));
    const result = await searchWeb({ provider: "kagi", query, count: 5, apiKey: key }, h.ports);
    expect(result.sources.map(source => source.title)).toEqual(["Web", "[Video] Video", "[News] News", "[Info] Info"]);
    expect(result).toMatchObject({ answer: "Because", relatedQuestions: ["Why?", "How?"], requestId: "trace" });
  });
  it("never exposes an echoed provider credential in an HTTP failure", async () => {
    const h = harness(() => new Response(`invalid token ${key}`, { status: 401 }));
    const error = await searchWeb({ provider: "brave", query, apiKey: key }, h.ports).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain(key);
  });
});

describe("keyless and session MCP contracts", () => {
  it.each([false, true])("Exa parses human-readable MCP content (SSE=%s)", async sse => {
    const h = harness(() => {
      const payload = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: `Title: Story\nURL: ${url}\nAuthor: Writer\nPublished Date: ${date}\nText: Evidence` }] } };
      return sse ? new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, { headers: { "content-type": "text/event-stream" } }) : json(payload);
    });
    const result = await searchWeb({ provider: "exa", query, count: 2 }, h.ports);
    expect(h.calls[0]!.url.href).toBe("https://mcp.exa.ai/mcp?tools=web_search_exa");
    expect(h.calls[0]!.headers.get("x-exa-source")).toBe("oh-my-pi");
    expect(h.calls[0]!.headers.has("Authorization")).toBe(false);
    expect(h.calls[0]!.body).toMatchObject({ jsonrpc: "2.0", method: "tools/call", params: { name: "web_search_exa", arguments: { query, numResults: 2 } } });
    expect(result.sources[0]).toMatchObject({ title: "Story", url, snippet: "Evidence", author: "Writer", publishedDate: date });
  });
  it.each(["structuredContent", "content"])("Parallel keyless MCP parses %s", async shape => {
    const data = { search_id: "parallel-id", results: [{ title: "Story", url, excerpts: ["First", "Second"], publish_date: date }] };
    const h = harness(() => json({ jsonrpc: "2.0", id: 1, result: shape === "structuredContent" ? { structuredContent: data } : { content: [{ type: "text", text: JSON.stringify(data) }] } }));
    const result = await searchWeb({ provider: "parallel", query, count: 2 }, h.ports);
    expect(h.calls[0]!.url.href).toBe("https://search.parallel.ai/mcp");
    expect(h.calls[0]!.body).toMatchObject({ method: "tools/call", params: { name: "web_search", arguments: { objective: query, search_queries: [query] } } });
    expect(h.calls[0]!.headers.has("x-api-key")).toBe(false);
    expect(result.sources[0]).toMatchObject({ url, snippet: "First\n\nSecond", publishedDate: date });
    expect(result.requestId).toBe("parallel-id");
  });
  it.each(["structuredContent", "content", "double-encoded", "empty"])("Z.AI session handshake and %s payload", async shape => {
    const data = { request_id: "zai-id", search_result: shape === "empty" ? [] : [{ title: "Story", link: url, content: "Evidence", publish_date: date, media: "Writer" }] };
    const h = harness(wire => {
      if (wire.body.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: wire.body.id, result: {} }), { headers: { "Mcp-Session-Id": "session-fixture" } });
      if (wire.body.method === "notifications/initialized") return new Response(null, { status: 202 });
      const result = shape === "structuredContent" ? { structuredContent: data }
        : { content: [{ type: "text", text: shape === "double-encoded" ? JSON.stringify(JSON.stringify(data)) : JSON.stringify(data) }] };
      return json({ jsonrpc: "2.0", id: wire.body.id, result });
    });
    const result = await searchWeb({ provider: "zai", query, count: 2, apiKey: key }, h.ports);
    expect(h.calls.map(wire => wire.body.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    for (const wire of h.calls) {
      expect(wire.url.href).toBe("https://api.z.ai/api/mcp/web_search_prime/mcp");
      expect(wire.headers.get("Authorization")).toBe(`Bearer ${key}`);
    }
    expect(h.calls[1]!.headers.get("Mcp-Session-Id")).toBe("session-fixture");
    expect(h.calls[2]!.headers.get("Mcp-Session-Id")).toBe("session-fixture");
    expect(h.calls[2]!.body).toMatchObject({ params: { name: "web_search_prime", arguments: { query, count: 2 } } });
    if (shape === "empty") expect(result.sources).toEqual([]);
    else expect(result.sources[0]).toMatchObject({ url, snippet: "Evidence", publishedDate: date, author: "Writer" });
  });
});

const htmlFixtures = {
  duckduckgo: `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(url)}">Story</a><a class="result__snippet">Evidence</a></div>`,
  startpage: `<div class="result"><a class="result-link" href="${url}"><h2 class="wgl-title">Story</h2></a><p class="description">Evidence</p></div>`,
  google: `<div class="tF2Cxc"><a href="/url?q=${encodeURIComponent(url)}"><h3>Story</h3></a><div class="VwiC3b">Evidence</div></div>`,
  ecosia: `<article data-test-id="organic-result"><a href="${url}"><h2 data-test-id="result-title">Story</h2></a><p data-test-id="web-result-description">Evidence</p></article>`,
  mojeek: `<ul class="results-standard"><li><h2><a class="title" href="${url}">Story</a></h2><p class="s">Evidence</p></li></ul>`,
};
const startpageHome = '<form action="/sp/search"><input type="hidden" name="sc" value="token"><input type="hidden" name="lui" value="english"></form>';
function htmlHarness() {
  return harness(wire => {
    const host = wire.url.hostname;
    if (host.includes("startpage") && wire.url.pathname === "/") return new Response(startpageHome);
    const provider = Object.keys(htmlFixtures).find(provider => host.includes(provider)) as keyof typeof htmlFixtures;
    if (!provider) throw new Error(`Unexpected external provider ${host}`);
    return new Response(htmlFixtures[provider]);
  });
}

describe("five public HTML providers", () => {
  it.each(Object.keys(htmlFixtures))("%s accepts an ordinary zero-result HTML page", async provider => {
    const h = harness(() => new Response("<html><body>No results</body></html>"));
    const renderSearchPage = vi.fn(async () => ({ html: "<html><body>No results</body></html>", status: 200, url: "https://example.org/" }));
    expect((await searchWeb({ provider, query }, { ...h.ports, renderSearchPage })).sources).toEqual([]);
    expect(renderSearchPage).not.toHaveBeenCalled();
  });
  it.each(Object.keys(htmlFixtures))("%s keeps HTML parsing and keyless transport", async provider => {
    const h = htmlHarness();
    const result = await searchWeb({ provider, query, count: 2 }, h.ports);
    expect(result.sources).toEqual([{ title: "Story", url, snippet: "Evidence" }]);
    expect(h.calls.every(wire => !wire.headers.has("Authorization"))).toBe(true);
    const last = h.calls.at(-1)!;
    if (provider === "duckduckgo") {
      expect(last.url.href).toBe("https://html.duckduckgo.com/html/");
      expect(last.init.method).toBe("POST");
      expect(Object.fromEntries(new URLSearchParams(String(last.init.body)))).toEqual({ q: query, kl: "us-en", b: "" });
    } else if (provider === "startpage") {
      expect(h.calls).toHaveLength(2);
      expect(last.url.href).toBe("https://www.startpage.com/sp/search");
      expect(last.init.method).toBe("POST");
      expect(Object.fromEntries(new URLSearchParams(String(last.init.body)))).toEqual({ sc: "token", lui: "english", query });
    } else {
      expect(last.url.searchParams.get("q")).toBe(query);
      if (provider === "google") expect(Object.fromEntries(last.url.searchParams)).toMatchObject({ num: "2", hl: "en", gl: "us", udm: "14", pws: "0" });
      if (provider === "mojeek") expect(Object.fromEntries(last.url.searchParams)).toMatchObject({ t: "2", arc: "none", lang: "en", lb: "en", theme: "dark" });
    }
  });
  it("public fans out to exactly five keyless sources and deduplicates their shared URL", async () => {
    const h = htmlHarness();
    const result = await searchWeb({ provider: "public", query, count: 2, apiKey: key }, h.ports);
    expect(new Set(h.calls.map(wire => wire.url.hostname))).toEqual(new Set(["www.startpage.com", "www.google.com", "html.duckduckgo.com", "www.ecosia.org", "www.mojeek.de"]));
    expect(result).toMatchObject({ provider: "public", authMode: "keyless", sources: [{ url }] });
    expect(result.sources).toHaveLength(1);
    // The product host always supplies count (default 6, clamped to 1..10).
    // The pinned public provider forwards that same count to each engine.
    expect(h.calls.find(wire => wire.url.hostname === "www.google.com")!.url.searchParams.get("num")).toBe("2");
    expect(h.calls.find(wire => wire.url.hostname === "www.mojeek.de")!.url.searchParams.get("t")).toBe("2");
    expect(h.calls.every(wire => !JSON.stringify({ url: wire.url.href, headers: [...wire.headers], body: wire.body }).includes(key))).toBe(true);
  });
  it("all public engines failing never calls a paid fallback", async () => {
    const h = harness(() => new Response("Unavailable", { status: 503 }));
    await expect(searchWeb({ provider: "public", query, apiKey: key }, h.ports)).rejects.toThrow();
    expect(h.calls.every(wire => /startpage|google|duckduckgo|ecosia|mojeek/.test(wire.url.hostname))).toBe(true);
  });
  it("public returns available results at the soft deadline without draining an unresponsive engine", async () => {
    vi.useFakeTimers();
    try {
      const h = htmlHarness();
      const fetch: WebFetch = (input, init) => String(input).includes("google.com")
        ? new Promise<Response>(() => undefined) : h.ports.fetch(input, init);
      let settled = false;
      let returned: unknown;
      const operation = searchWeb({ provider: "public", query }, { ...h.ports, fetch }).then(result => {
        settled = true;
        returned = result;
      });
      await vi.advanceTimersByTimeAsync(5_001);
      expect(settled).toBe(true);
      expect(returned).toMatchObject({ provider: "public", sources: [{ url }] });
      await operation;
    } finally { vi.useRealTimers(); }
  });
  it("covers every advertised pure provider", () => {
    expect(new Set([...apiFixtures.map(fixture => fixture.provider), "zai", ...Object.keys(htmlFixtures), "public"])).toEqual(new Set(WEB_SEARCH_PROVIDERS));
  });
});
