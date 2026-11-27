import { describe, expect, it } from "vitest";
import { applyQueryConstraints, formatQuery, formatScraperQuery, parseSearchQuery } from "./query.js";
import { renderSearchResult, searchWeb } from "./search.js";
import type { WebFetch, WebSearchSource } from "./types.js";

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
const source = (url: string, publishedDate?: string): WebSearchSource => ({ title: "Story", url, snippet: "Evidence", author: "Writer", ...(publishedDate ? { publishedDate } : {}) });
const query = "story site:example.org/docs -site:blocked.example.org after:2025-01-01 before:2026-01-01 filetype:pdf";
type Wire = { url: URL; body: Record<string, any>; headers: Headers; form: URLSearchParams };
async function request(provider: string, input = query, apiKey: string | null = "fixture-key", payload: unknown = { results: [] }) {
  const calls: Wire[] = [];
  const fetch: WebFetch = async (input, init = {}) => {
    calls.push({ url: new URL(String(input)), body: typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : {},
      headers: new Headers(init.headers), form: new URLSearchParams(typeof init.body === "string" ? init.body : undefined) });
    return json(payload);
  };
  const result = await searchWeb({ provider, query: input, count: 10, apiKey: apiKey ?? undefined }, { fetch, signal: new AbortController().signal, searxngEndpoint: "https://searx.example.org" });
  return { calls, result };
}

describe("pinned free-query parsing and lenient result constraints", () => {
  it("normalizes existing aliases, domains, extensions and date bounds", () => {
    const parsed = parseSearchQuery('"story craft" domain:https://Example.org/docs -host:bad.example ext:.PDF since:2025-01-01 until:2026-01-01');
    expect(parsed).toMatchObject({ sites: ["example.org/docs"], excludedSites: ["bad.example"], filetypes: ["pdf"], after: "2025-01-01", before: "2026-01-01", hasConstraints: true });
    expect(formatQuery(parsed, { phrases: true })).toBe('"story craft"');
  });

  it("keeps provider metadata while enforcing matching site paths and file types", () => {
    const hit = source("https://www.example.org/docs/story.PDF?download=1", "2025-06-01");
    const result = applyQueryConstraints([source("https://elsewhere.org/docs/a.pdf"), source("https://example.org/other/a.pdf"), source("https://example.org/docs/a.html"), hit], parseSearchQuery(query));
    expect(result).toEqual({ sources: [hit], dropped: [] });
    expect(result.sources[0]).toBe(hit);
  });

  it("uses inclusive lower and exclusive upper dates, keeping undated sources", () => {
    const lower = source("https://example.org/a", "2025-01-01");
    const unknown = source("https://example.org/b");
    expect(applyQueryConstraints([lower, unknown, source("https://example.org/c", "2026-01-01"), source("https://example.org/d", "2024-12-31")], parseSearchQuery("story after:2025-01-01 before:2026-01-01")).sources).toEqual([lower, unknown]);
  });

  it("relaxes only dimensions that would eliminate all results", () => {
    const hit = source("https://example.org/a.html");
    const filtered = applyQueryConstraints([hit, source("https://elsewhere.org/a.pdf")], parseSearchQuery("story site:example.org filetype:pdf"));
    expect(filtered.sources).toEqual([hit]);
    expect(filtered.dropped).toEqual(["filetype:pdf"]);
  });

  it("retains ordinary query bytes and makes directive-only searches nonempty", () => {
    expect(formatScraperQuery("  story   craft ")).toBe("  story   craft ");
    expect(formatQuery(parseSearchQuery("site:example.org"), {})).not.toBe("");
  });

  it("demotes path-site and inurl keywords for scraped engines without losing postfilters", () => {
    const formatted = formatScraperQuery("story site:github.com/acme inurl:issues filetype:pdf");
    expect(formatted).toContain("acme");
    expect(formatted).toContain("issues");
    expect(formatted).not.toContain("site:github.com/acme");
    expect(formatted).not.toContain("inurl:");
    expect(formatted).toContain("filetype:pdf");
  });
});

describe("provider query parameter parity", () => {
  it("Tavily maps native filters and final source constraints", async () => {
    const hit = source("https://example.org/docs/story.pdf", "2025-06-01");
    const { calls, result } = await request("tavily", query, "fixture-key", { results: [source("https://other.org/docs/a.pdf"), source("https://example.org/docs/old.pdf", "2024-01-01"), hit] });
    expect(calls[0]!.body).toMatchObject({ query: "story", include_domains: ["example.org"], exclude_domains: ["blocked.example.org"], start_date: "2025-01-01", end_date: "2026-01-01" });
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]).toMatchObject(hit);
  });

  it("Exa REST maps domains and dates, while keyless MCP receives text operators", async () => {
    const keyed = await request("exa");
    expect(keyed.calls[0]!.body).toMatchObject({ query: "story", includeDomains: ["example.org"], excludeDomains: ["blocked.example.org"], startPublishedDate: "2025-01-01", endPublishedDate: "2026-01-01", contents: { summary: { query: "story" } } });
    const keyless = await request("exa", query, null, { jsonrpc: "2.0", result: { content: [{ type: "text", text: "No results" }] } });
    expect(keyless.calls[0]!.body.params.arguments.query).toBe("story site:example.org -site:blocked.example.org after:2025-01-01 before:2026-01-01");
  });

  it("Brave uses absolute freshness with remaining inline operators", async () => {
    const { calls } = await request("brave", query, "fixture-key", { web: { results: [] } });
    expect(calls[0]!.url.searchParams.get("freshness")).toBe("2025-01-01to2026-01-01");
    expect(calls[0]!.url.searchParams.get("q")).toContain("filetype:pdf");
    expect(calls[0]!.url.searchParams.get("q")).not.toMatch(/after:|before:/);
  });

  it("Jina maps exactly one include host to X-Site and multiple hosts inline", async () => {
    const single = await request("jina", query, "fixture-key", { data: [] });
    expect(single.calls[0]!.headers.get("X-Site")).toBe("example.org");
    expect(decodeURIComponent(single.calls[0]!.url.pathname)).toBe("/story filetype:pdf");
    const multi = await request("jina", "story site:a.org site:b.org", "fixture-key", { data: [] });
    expect(multi.calls[0]!.headers.has("X-Site")).toBe(false);
    expect(decodeURIComponent(multi.calls[0]!.url.pathname)).toContain("site:a.org");
  });

  it("Firecrawl moves date bounds into Google tbs", async () => {
    const { calls } = await request("firecrawl", query, "fixture-key", { success: true, data: { web: [] } });
    expect(calls[0]!.body.tbs).toBe("cdr:1,cd_min:01/01/2025,cd_max:01/01/2026");
    expect(calls[0]!.body.query).not.toMatch(/after:|before:/);
  });

  it("Parallel REST respects native include precedence, MCP uses inline dates", async () => {
    const keyed = await request("parallel");
    expect(keyed.calls[0]!.body).toMatchObject({ objective: "story", search_queries: ["story"], source_policy: { include_domains: ["example.org"], after_date: "2025-01-01" } });
    expect(keyed.calls[0]!.body.source_policy).not.toHaveProperty("exclude_domains");
    const keyless = await request("parallel", query, null, { jsonrpc: "2.0", result: { structuredContent: { results: [] } } });
    expect(keyless.calls[0]!.body.params.arguments.search_queries[0]).toContain("before:2026-01-01");
  });

  it("Tinyfish maps hosts and locale without unsupported date operators", async () => {
    const { calls } = await request("tinyfish", query + " lang:zh-TW");
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toMatchObject({ include_domains: "example.org", exclude_domains: "blocked.example.org", query: "story filetype:pdf", language: "zh", location: "TW" });
  });

  it.each(["kimi", "synthetic", "ollama"])("%s emits its pinned subset of operators", async provider => {
    const { calls } = await request(provider);
    const text = calls[0]!.body[provider === "kimi" ? "text_query" : "query"] as string;
    expect(text).toContain("site:example.org/docs");
    expect(text).not.toMatch(/after:|before:/);
    expect(text.includes("filetype:pdf")).toBe(provider === "kimi");
  });

  it("DuckDuckGo locale aliases and date demotion preserve form behavior", async () => {
    const forms: URLSearchParams[] = [];
    const fetch: WebFetch = async (_url, init) => { forms.push(new URLSearchParams(String(init?.body))); return new Response("<html>No results found</html>"); };
    await searchWeb({ provider: "duckduckgo", query: "story lang:zh-TW after:2025-01-01" }, { fetch, signal: new AbortController().signal });
    expect(forms[0]!.get("kl")).toBe("tw-tzh");
    expect(forms[0]!.get("q")).toBe("story");
  });

  it("reports relaxed constraints to the model while preserving usable sources", async () => {
    const { result } = await request("tavily", "story site:missing.org", "fixture-key", { results: [source("https://example.org/story")] });
    expect(result.sources).toHaveLength(1);
    expect(renderSearchResult(result, "story site:missing.org")).toContain("constraint was relaxed");
    expect(renderSearchResult(result, "story site:missing.org")).toContain("https://example.org/story");
  });
});
