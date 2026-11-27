import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSpecialUrl, specialHandlers, type ScraperPorts } from "./scrapers/index.js";
import { fetchFromHost } from "./scrapers/transport.js";

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
function ports(fetch: ScraperPorts["fetch"]): ScraperPorts {
  return { fetch, signal: new AbortController().signal,
    convertDocument: async () => { throw new Error("Unexpected document conversion"); } };
}
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("pinned site parsers through request-scoped host transport", () => {
  it("routes GitHub blobs to raw source and preserves source content", async () => {
    const fetch = vi.fn(async () => new Response("export const fact = true;", { headers: { "content-type": "text/plain" } }));
    const globalFetch = vi.fn(() => { throw new Error("Global network forbidden"); });
    vi.stubGlobal("fetch", globalFetch);
    const result = await handleSpecialUrl("https://github.com/example/book/blob/main/story.ts", ports(fetch));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0]).toBe("https://raw.githubusercontent.com/example/book/main/story.ts");
    expect(result).toMatchObject({ method: "github-raw", content: "export const fact = true;",
      finalUrl: "https://raw.githubusercontent.com/example/book/main/story.ts" });
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("reads GitHub issue body and comments without adopting ambient application credentials", async () => {
    vi.stubEnv("GITHUB_TOKEN", "application-token-must-stay-private");
    vi.stubEnv("GH_TOKEN", "another-application-token");
    const calls: Array<{ url: string; headers: Headers }> = [];
    const fetch: ScraperPorts["fetch"] = async (input, init) => {
      const url = String(input);
      calls.push({ url, headers: new Headers(init?.headers) });
      if (url.endsWith("/issues/7")) return json({ title: "Story issue", number: 7, state: "open", user: { login: "author" },
        created_at: "2026-09-01", updated_at: "2026-09-02", body: "Original evidence", labels: [], comments: 1 });
      if (url.endsWith("/issues/7/comments?per_page=100&page=1")) return json([{ user: { login: "reviewer" }, created_at: "2026-09-02", body: "Confirmed detail" }]);
      throw new Error(`Unexpected URL ${url}`);
    };
    const result = await handleSpecialUrl("https://github.com/example/book/issues/7", ports(fetch));
    expect(calls.map(call => call.url)).toEqual([
      "https://api.github.com/repos/example/book/issues/7",
      "https://api.github.com/repos/example/book/issues/7/comments?per_page=100&page=1",
    ]);
    expect(calls.every(call => !call.headers.has("authorization"))).toBe(true);
    expect(result?.content).toContain("Original evidence");
    expect(result?.content).toContain("Confirmed detail");
    expect(result?.content).toContain("## Comments (1)");
  });

  it("preserves Hacker News API routing and threaded source text", async () => {
    const calls: string[] = [];
    const fetch: ScraperPorts["fetch"] = async input => {
      const url = String(input); calls.push(url);
      if (url.endsWith("/item/10.json")) return json({ id: 10, title: "Research story", by: "author", time: 1_700_000_000, kids: [11], descendants: 1 });
      if (url.endsWith("/item/11.json")) return json({ id: 11, by: "reader", time: 1_700_000_001, text: "A <i>source</i> &amp; evidence" });
      throw new Error(`Unexpected URL ${url}`);
    };
    const result = await handleSpecialUrl("https://news.ycombinator.com/item?id=10", ports(fetch));
    expect(calls).toEqual(["https://hacker-news.firebaseio.com/v0/item/10.json", "https://hacker-news.firebaseio.com/v0/item/11.json"]);
    expect(result).toMatchObject({ method: "hackernews" });
    expect(result?.content).toContain("# Research story");
    expect(result?.content).toContain("A *source* & evidence");
  });

  it("keeps concurrent reads and nested requests on their own injected hosts", async () => {
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let arrived = 0;
    const makeFetch = (owner: string): ScraperPorts["fetch"] => async input => {
      if (String(input).endsWith("/issues/7")) {
        if (++arrived === 2) release();
        await barrier;
        return json({ title: owner, number: 7, state: "open", user: { login: owner }, created_at: "2026-09-01", updated_at: "2026-09-01", body: `${owner} body`, labels: [], comments: 1 });
      }
      return json([{ user: { login: owner }, created_at: "2026-09-01", body: `${owner} comment` }]);
    };
    const [one, two] = await Promise.all(["one", "two"].map(owner => handleSpecialUrl("https://github.com/example/book/issues/7", ports(makeFetch(owner)))));
    expect(one?.content).toContain("one comment");
    expect(one?.content).not.toContain("two");
    expect(two?.content).toContain("two comment");
    expect(two?.content).not.toContain("one");
  });

  it("returns null for an unknown site without starting network calls", async () => {
    const fetch = vi.fn(async () => new Response("Unexpected"));
    expect(await handleSpecialUrl("https://unrecognized.example.net/document", ports(fetch))).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(specialHandlers.length).toBe(74);
  });

  it("does not permit transport outside an authorized request context", () => {
    expect(() => fetchFromHost("https://example.net")).toThrow("host request context");
  });
});
