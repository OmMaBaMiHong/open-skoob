import { createHash } from "node:crypto";
import { CheerioCrawler } from "@crawlee/cheerio";
import type { TrendFetchContext } from "../model.js";
import type { RawTrendItem } from "../model.js";
import type { TrendSource } from "../source.js";

export class CrawleeTrendSource implements TrendSource {
  readonly id: string;
  private readonly url: URL;
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly minRequestIntervalMs: number;
  private readonly titleSelector: string;
  private readonly summarySelector: string;
  private readonly linkSelector: string;
  private lastFetchAt = 0;

  constructor(options: {
    readonly sourceId: string;
    readonly url: string;
    readonly allowedHosts: ReadonlyArray<string>;
    readonly minRequestIntervalMs: number;
    readonly titleSelector?: string;
    readonly summarySelector?: string;
    readonly linkSelector?: string;
  }) {
    this.id = options.sourceId;
    this.url = new URL(options.url);
    this.allowedHosts = new Set(options.allowedHosts.map((host) => host.toLowerCase()));
    if (!this.allowedHosts.has(this.url.hostname.toLowerCase())) {
      throw new Error(`Crawlee source ${this.id} URL host is outside the allowlist.`);
    }
    if (!Number.isInteger(options.minRequestIntervalMs) || options.minRequestIntervalMs < 0) {
      throw new Error(`Crawlee source ${this.id} request interval must be a non-negative integer.`);
    }
    if (this.allowedHosts.size === 0) throw new Error(`Crawlee source ${this.id} requires a host allowlist.`);
    this.minRequestIntervalMs = options.minRequestIntervalMs;
    this.titleSelector = options.titleSelector ?? "article h2, article h3, .title";
    this.summarySelector = options.summarySelector ?? "article p, .summary";
    this.linkSelector = options.linkSelector ?? "article a, a.title";
  }

  async fetch(context: TrendFetchContext): Promise<ReadonlyArray<RawTrendItem>> {
    context.signal.throwIfAborted();
    const elapsed = Date.now() - this.lastFetchAt;
    if (elapsed < this.minRequestIntervalMs) {
      await waitWithSignal(this.minRequestIntervalMs - elapsed, context.signal);
    }
    this.lastFetchAt = Date.now();
    const items: RawTrendItem[] = [];
    let robotsDeniedUrl: string | undefined;
    const crawler = new CheerioCrawler({
      maxConcurrency: 1,
      maxRequestsPerCrawl: 1,
      respectRobotsTxtFile: { userAgent: "SkoobBot" },
      onSkippedRequest: async ({ url, reason }) => {
        if (reason === "robotsTxt") robotsDeniedUrl = url;
      },
      preNavigationHooks: [async ({ request }) => {
        const host = new URL(request.url).hostname.toLowerCase();
        if (!this.allowedHosts.has(host)) throw new Error(`Crawlee redirect host ${host} is outside the allowlist.`);
      }],
      requestHandler: async ({ request, $, log }) => {
        const host = new URL(request.url).hostname.toLowerCase();
        if (!this.allowedHosts.has(host)) throw new Error(`Crawlee response host ${host} is outside the allowlist.`);
        $(this.titleSelector).each((index, element) => {
          const title = $(element).text().trim();
          if (!title) return;
          const container = $(element).closest("article").length > 0 ? $(element).closest("article") : $(element).parent();
          const summary = container.find(this.summarySelector).first().text().trim();
          const link = container.find(this.linkSelector).first().attr("href") || request.url;
          const sourceUrl = new URL(link, request.url).toString();
          const id = `${this.id}:${index + 1}:${createHash("sha256").update(`${title}\n${sourceUrl}`).digest("hex").slice(0, 16)}`;
          items.push({
            id,
            sourceId: this.id,
            sourceUrl,
            title,
            summary,
            capturedAt: context.scheduledAt,
            rank: index + 1,
            contentSha256: createHash("sha256").update(`${title}\n${summary}`).digest("hex"),
          });
        });
        log.debug(`Crawlee source ${this.id} extracted ${items.length} items.`);
      },
    });
    await crawler.run([this.url.toString()]);
    if (robotsDeniedUrl) throw new Error(`Crawlee source ${this.id} was denied by robots.txt: ${robotsDeniedUrl}`);
    return items;
  }
}

async function waitWithSignal(durationMs: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, durationMs);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Crawlee source fetch aborted."));
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}
