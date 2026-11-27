import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FanqieRadarSource,
  QidianRadarSource,
  type RadarSource,
} from "@skoob/core";
import {
  RawTrendItemSchema,
  SourceHealthSchema,
  TrendSnapshotSchema,
  type TrendFetchContext,
} from "../model.js";
import {
  collectTrendSource,
  collectTrendSources,
} from "../source.js";
import { RankingTrendSource } from "../sources/ranking-compat.js";
import { RssHubTrendSource } from "../sources/rsshub.js";
import { CrawleeTrendSource } from "../sources/crawlee.js";
import { PrioritizedTrendSource } from "../source-policy.js";
import { assembleConfiguredTrendSources } from "../configured-sources.js";

const scheduledAt = "2026-07-25T02:00:00.000Z";

afterEach(() => {
  vi.restoreAllMocks();
});

function context(): TrendFetchContext {
  return { scheduledAt, signal: new AbortController().signal };
}

function fixture(path: string): Promise<string> {
  return readFile(new URL(`./fixtures/${path}`, import.meta.url), "utf-8");
}

describe("Tianmo TrendSource contracts", () => {
  it("assembles configured logical sources and executes candidates in policy order", async () => {
    const rss = await fixture("rsshub-feed.xml");
    const calls: string[] = [];
    const fetchImpl: typeof globalThis.fetch = async (input) => {
      calls.push(String(input));
      if (String(input).includes("fanqie")) return new Response("offline", { status: 503 });
      return new Response(rss, { status: 200 });
    };
    const sources = assembleConfiguredTrendSources([{
      id: "fiction",
      candidates: [
        { id: "rss", type: "rss", tier: "rsshub", url: "https://rsshub.example/fiction" },
        { id: "fanqie", type: "ranking", tier: "official-api", platform: "fanqie", sourceUrl: "https://fanqie.example/rank" },
      ],
    }], { fetchImpl });

    expect([...sources.keys()]).toEqual(["fiction"]);
    const items = await sources.get("fiction")?.fetch(context());
    expect(items?.[0]).toMatchObject({ sourceId: "rss", title: "热点样本甲" });
    expect(calls).toEqual([expect.stringContaining("fanqie"), "https://rsshub.example/fiction"]);
  });

  it("refuses duplicate logical sources before constructing network adapters", () => {
    const configured = {
      id: "fiction",
      candidates: [{ id: "rss", type: "rss", tier: "rsshub", url: "https://rsshub.example/fiction" }],
    } satisfies import("@skoob/core").TianmoSourceConfig;
    expect(() => assembleConfiguredTrendSources([configured, configured])).toThrow(/duplicate.*source/i);
  });

  it("adapts existing Fanqie and Qidian Radar sources without changing legacy fields", async () => {
    const payload = await fixture("fanqie-ranking.json");
    const html = await fixture("qidian-ranking.html");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      return url.includes("fanqiesdk")
        ? new Response(payload, { status: 200 })
        : new Response(html, { status: 200 });
    });

    const rankingSources = [
      new RankingTrendSource({ sourceId: "fanqie", sourceUrl: "https://fanqie.example/rank", source: new FanqieRadarSource() }),
      new RankingTrendSource({ sourceId: "qidian", sourceUrl: "https://qidian.example/rank", source: new QidianRadarSource() }),
    ];
    const [fanqie, qidian] = await Promise.all(rankingSources.map((source) => source.fetch(context())));

    expect(fanqie).toHaveLength(4);
    expect(fanqie[0]).toMatchObject({ sourceId: "fanqie", title: "榜单样本甲", sourceUrl: "https://fanqie.example/rank" });
    expect(fanqie[0]!.id).toMatch(/^fanqie:/);
    expect(fanqie[0]!.contentSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(qidian[0]).toMatchObject({ sourceId: "qidian", title: "起点样本甲" });
    expect(RawTrendItemSchema.safeParse(fanqie[0]).success).toBe(true);
  });

  it("parses RSS 2.0 and Atom-like feeds, preserves provenance, and accepts empty feeds", async () => {
    const rss = await fixture("rsshub-feed.xml");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(rss, { status: 200 }));
    const source = new RssHubTrendSource({ sourceId: "rsshub-novel", url: "https://rsshub.example/novel/ranking" });
    const items = await source.fetch(context());

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "rsshub-novel:rss-item-001",
      sourceId: "rsshub-novel",
      sourceUrl: "https://source.example.invalid/items/1",
      title: "热点样本甲",
      publishedAt: "2026-07-25T01:00:00.000Z",
    });

    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response(
      "<?xml version=\"1.0\"?><feed xmlns=\"http://www.w3.org/2005/Atom\"></feed>",
      { status: 200 },
    ));
    await expect(source.fetch(context())).resolves.toEqual([]);
  });

  it("decodes only predefined XML and numeric entities in feed text", async () => {
    const encoded = `<?xml version="1.0"?><rss><channel><item><guid>encoded-1</guid><title>Rule &quot;Seven&quot; &amp; &#x4E2D;&#25991;</title><description>A &lt; B</description></item></channel></rss>`;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(encoded, { status: 200 }));
    const source = new RssHubTrendSource({ sourceId: "encoded-feed", url: "https://feed.example/encoded" });

    await expect(source.fetch(context())).resolves.toMatchObject([{
      title: "Rule \"Seven\" & 中文",
      summary: "A < B",
    }]);
  });

  it("uses validator-backed HTTP cache revalidation without fabricating feed data", async () => {
    const rss = await fixture("rsshub-feed.xml");
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(rss, { status: 200, headers: { etag: "feed-v1" } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    const source = new RssHubTrendSource({ sourceId: "rsshub-cache", url: "https://rsshub.example/cache" });

    const first = await source.fetch(context());
    const second = await source.fetch({ ...context(), scheduledAt: "2026-07-25T03:00:00.000Z" });

    expect(second).toEqual(first.map((item) => ({ ...item, capturedAt: "2026-07-25T03:00:00.000Z" })));
    const requestInit = fetchMock.mock.calls[1]?.[1];
    expect(requestInit && typeof requestInit === "object" && "headers" in requestInit ? requestInit.headers : undefined)
      .toMatchObject({ "If-None-Match": "feed-v1" });
  });

  it("uses official sources before RSSHub and Crawlee fallback", async () => {
    const calls: string[] = [];
    const source = new PrioritizedTrendSource({
      sourceId: "priority",
      candidates: [
        { id: "crawler", tier: "crawlee", source: { id: "crawler", async fetch() { calls.push("crawler"); return [{ id: "crawl", sourceId: "crawler", sourceUrl: "https://crawl.example/item", title: "crawler", summary: "", capturedAt: scheduledAt, contentSha256: "a".repeat(64) }]; } } },
        { id: "rss", tier: "rsshub", source: { id: "rss", async fetch() { calls.push("rss"); return [{ id: "rss", sourceId: "rss", sourceUrl: "https://rss.example/item", title: "rss", summary: "", capturedAt: scheduledAt, contentSha256: "b".repeat(64) }]; } } },
        { id: "official", tier: "official-api", source: { id: "official", async fetch() { calls.push("official"); throw new Error("offline"); } } },
      ],
    });
    const items = await source.fetch(context());
    expect(items[0]?.title).toBe("rss");
    expect(calls).toEqual(["official", "rss"]);
  });

  it("turns malformed XML, 429, and thrown timeout into explicit failed source health", async () => {
    const malformed = await fixture("malformed-feed.xml");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(malformed, { status: 200 }));
    const source = new RssHubTrendSource({ sourceId: "rsshub-broken", url: "https://rsshub.example/broken" });
    await expect(collectTrendSource(source, context())).resolves.toMatchObject({
      items: [],
      health: { sourceId: "rsshub-broken", status: "failed", consecutiveFailures: 1 },
    });

    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response("rate limited", { status: 429 }));
    await expect(collectTrendSource(source, context())).resolves.toMatchObject({
      health: { status: "failed", error: expect.stringContaining("429") },
    });

    const timeoutSource: RadarSource = {
      name: "timeout",
      async fetch() { throw new Error("request timeout"); },
    };
    const timeout = new RankingTrendSource({ sourceId: "timeout", sourceUrl: "https://timeout.example", source: timeoutSource });
    await expect(collectTrendSource(timeout, context())).resolves.toMatchObject({
      health: { sourceId: "timeout", status: "failed", error: "request timeout" },
    });
  });

  it("creates a typed snapshot with coverage and rejects fabricated missing provenance", async () => {
    const source: RankingTrendSource = new RankingTrendSource({
      sourceId: "fixture",
      sourceUrl: "https://fixture.example/rank",
      source: { name: "fixture", async fetch() { return { platform: "fixture", entries: [{ title: "样本", author: "作者", category: "悬疑", extra: "" }] }; } },
    });
    const snapshot = await collectTrendSources({
      id: "snapshot-1",
      scheduledAt,
      sources: [source],
      signal: new AbortController().signal,
    });
    expect(snapshot.coverage).toBe(1);
    expect(snapshot.items[0]!.capturedAt).toBe(scheduledAt);
    expect(TrendSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(SourceHealthSchema.safeParse(snapshot.sourceHealth[0]).success).toBe(true);
    expect(TrendSnapshotSchema.safeParse({ ...snapshot, items: [{ ...snapshot.items[0], contentSha256: "" }] }).success).toBe(false);
  });

  it("collects at most ten items in deterministic source-balanced order", async () => {
    const item = (sourceId: string, index: number) => ({
      id: `${sourceId}-${index}`,
      sourceId,
      sourceUrl: `https://${sourceId}.example/${index}`,
      title: `${sourceId} ${index}`,
      summary: "",
      capturedAt: scheduledAt,
      contentSha256: String(index).padStart(64, sourceId === "alpha" ? "a" : "b"),
    });
    const sources = ["alpha", "beta"].map((sourceId) => ({
      id: sourceId,
      async fetch() {
        return Array.from({ length: 8 }, (_, index) => item(sourceId, index + 1));
      },
    }));

    const snapshot = await collectTrendSources({
      id: "snapshot-balanced",
      scheduledAt,
      sources,
      maxItems: 10,
      signal: new AbortController().signal,
    });

    expect(snapshot.items.map(({ id }) => id)).toEqual([
      "alpha-1", "beta-1", "alpha-2", "beta-2", "alpha-3",
      "beta-3", "alpha-4", "beta-4", "alpha-5", "beta-5",
    ]);
  });

  it("rejects Crawlee startup outside the explicit host allowlist", () => {
    expect(() => new CrawleeTrendSource({
      sourceId: "crawl",
      url: "https://news.example.invalid/hot",
      allowedHosts: ["allowed.example.invalid"],
      minRequestIntervalMs: 0,
    })).toThrow(/allowlist|allowed/i);

    expect(() => new CrawleeTrendSource({
      sourceId: "crawl",
      url: "https://allowed.example.invalid/hot",
      allowedHosts: ["allowed.example.invalid"],
      minRequestIntervalMs: -1,
    })).toThrow(/interval/i);
  });

  it("reports robots.txt denial as failed acquisition and crawls when allowed", async () => {
    let deny = true;
    const server: Server = createServer((request, response) => {
      if (request.url === "/robots.txt") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end(deny ? "User-agent: SkoobBot\nDisallow: /hot\n" : "User-agent: SkoobBot\nDisallow:\n");
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<article><h2>真实热点</h2><p class=summary>真实摘要</p></article>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Crawler test server did not expose an address.");
      const url = `http://127.0.0.1:${address.port}/hot`;
      const denied = await collectTrendSource(new CrawleeTrendSource({
        sourceId: "crawl-robots",
        url,
        allowedHosts: ["127.0.0.1"],
        minRequestIntervalMs: 0,
      }), context());
      expect(denied.items).toEqual([]);
      expect(denied.health.status).toBe("failed");
      expect(denied.health.error).toMatch(/robots/i);

      deny = false;
      const allowed = await collectTrendSource(new CrawleeTrendSource({
        sourceId: "crawl-allowed",
        url,
        allowedHosts: ["127.0.0.1"],
        minRequestIntervalMs: 0,
      }), context());
      expect(allowed.health.status).toBe("healthy");
      expect(allowed.items).toHaveLength(1);
      expect(allowed.items[0]).toMatchObject({ title: "真实热点", summary: "真实摘要" });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
