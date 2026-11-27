import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import type { TrendFetchContext } from "../model.js";
import type { RawTrendItem } from "../model.js";
import type { TrendSource } from "../source.js";

interface FeedEntry {
  readonly id?: unknown;
  readonly guid?: unknown;
  readonly title?: unknown;
  readonly link?: unknown;
  readonly description?: unknown;
  readonly summary?: unknown;
  readonly pubDate?: unknown;
  readonly published?: unknown;
  readonly updated?: unknown;
}

export class RssHubTrendSource implements TrendSource {
  readonly id: string;
  private readonly url: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private cachedBody: string | undefined;
  private cachedEtag: string | undefined;
  private cachedLastModified: string | undefined;

  constructor(options: { readonly sourceId: string; readonly url: string; readonly fetchImpl?: typeof globalThis.fetch }) {
    this.id = options.sourceId;
    this.url = new URL(options.url).toString();
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async fetch(context: TrendFetchContext): Promise<ReadonlyArray<RawTrendItem>> {
    const headers: Record<string, string> = {
      Accept: "application/rss+xml, application/atom+xml, application/xml",
    };
    if (this.cachedEtag) headers["If-None-Match"] = this.cachedEtag;
    if (this.cachedLastModified) headers["If-Modified-Since"] = this.cachedLastModified;
    const response = await this.fetchImpl(this.url, { signal: context.signal, headers });
    let raw: string;
    if (response.status === 304) {
      if (this.cachedBody === undefined) throw new Error(`RSSHub ${this.id} returned 304 without a cached feed.`);
      raw = this.cachedBody;
    } else {
      if (!response.ok) throw new Error(`RSSHub ${this.id} returned HTTP ${response.status}.`);
      raw = await response.text();
      this.cachedBody = raw;
      this.cachedEtag = response.headers.get("etag") ?? undefined;
      this.cachedLastModified = response.headers.get("last-modified") ?? undefined;
    }
    const parser = new XMLParser({ ignoreAttributes: false, trimValues: true, processEntities: false });
    let parsed: unknown;
    try {
      parsed = parser.parse(raw);
    } catch (error) {
      throw new Error(`RSSHub ${this.id} XML parse failed: ${String(error)}`);
    }
    const entries = feedEntries(parsed);
    return entries.map((entry, index) => toTrendItem(this.id, this.url, entry, index + 1, context.scheduledAt));
  }
}

function feedEntries(value: unknown): FeedEntry[] {
  if (!value || typeof value !== "object") throw new Error("RSSHub feed root must be an object.");
  const root = value as Record<string, unknown>;
  const rss = root.rss as Record<string, unknown> | undefined;
  const channel = rss?.channel as Record<string, unknown> | undefined;
  const atom = root.feed as Record<string, unknown> | undefined;
  const values = channel?.item ?? atom?.entry ?? [];
  if (!Array.isArray(values)) return values && typeof values === "object" ? [values as FeedEntry] : [];
  return values.filter((entry): entry is FeedEntry => Boolean(entry) && typeof entry === "object");
}

function toTrendItem(sourceId: string, feedUrl: string, entry: FeedEntry, rank: number, capturedAt: string): RawTrendItem {
  const title = stringValue(entry.title);
  if (!title) throw new Error(`RSSHub ${sourceId} item ${rank} has no title.`);
  const summary = stringValue(entry.description) || stringValue(entry.summary);
  const sourceUrl = linkValue(entry.link) || feedUrl;
  const externalId = stringValue(entry.guid) || stringValue(entry.id) || `${rank}:${title}`;
  const publishedAt = parseDate(entry.pubDate) || parseDate(entry.published) || parseDate(entry.updated);
  const contentSha256 = createHash("sha256").update(`${title}\n${summary}`).digest("hex");
  return {
    id: `${sourceId}:${externalId}`,
    sourceId,
    sourceUrl,
    title,
    summary,
    capturedAt,
    ...(publishedAt ? { publishedAt } : {}),
    rank,
    contentSha256,
  };
}

function stringValue(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? decodeXmlText(String(value).trim()) : "";
}

function linkValue(value: unknown): string {
  if (typeof value === "string") return decodeXmlText(value.trim());
  if (value && typeof value === "object") {
    const href = (value as Record<string, unknown>)["@_href"];
    if (typeof href === "string") return decodeXmlText(href.trim());
  }
  return "";
}

function decodeXmlText(value: string): string {
  const predefined: Readonly<Record<string, string>> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    quot: '"',
  };
  return value.replace(/&(amp|apos|gt|lt|quot|#\d+|#x[0-9a-f]+);/giu, (entity, name: string) => {
    const named = predefined[name.toLowerCase()];
    if (named !== undefined) return named;
    const codePoint = name.toLowerCase().startsWith("#x")
      ? Number.parseInt(name.slice(2), 16)
      : Number.parseInt(name.slice(1), 10);
    return Number.isInteger(codePoint)
      && codePoint >= 0
      && codePoint <= 0x10ffff
      && !(codePoint >= 0xd800 && codePoint <= 0xdfff)
      ? String.fromCodePoint(codePoint)
      : entity;
  });
}

function parseDate(value: unknown): string | undefined {
  const raw = stringValue(value);
  if (!raw) return undefined;
  const timestamp = Date.parse(raw);
  return Number.isNaN(timestamp) ? undefined : new Date(timestamp).toISOString();
}
