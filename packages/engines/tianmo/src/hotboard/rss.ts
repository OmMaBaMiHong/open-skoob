import type { HotboardItem } from "./types.js";
import { fetchHotboardText } from "./http.js";
import { XMLParser } from "fast-xml-parser";

interface RssFeedShape {
  rss?: {
    channel?: {
      item?: RssItemShape | RssItemShape[];
    };
  };
  feed?: {
    entry?: AtomEntryShape | AtomEntryShape[];
  };
}

interface RssItemShape {
  title?: string;
  link?: string | { "@_href"?: string; href?: string };
  guid?: string;
  description?: string;
  summary?: string;
}

interface AtomEntryShape extends RssItemShape {
  id?: string;
}

const parser = new XMLParser({ ignoreAttributes: false });

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function entryLink(entry: RssItemShape): string | undefined {
  if (typeof entry.link === "string") return entry.link;
  if (entry.link && typeof entry.link === "object") return entry.link["@_href"] ?? entry.link.href;
  return undefined;
}

/** 抓取 RSS/Atom 并统一为热榜条目(用于 Solidot/PCBeta/AIHOT 一类 RSS 源)。 */
export async function fetchHotboardRss(url: string, headers?: Readonly<Record<string, string>>, limit = 30): Promise<ReadonlyArray<HotboardItem>> {
  const xml = await fetchHotboardText(url, headers);
  let parsed: RssFeedShape;
  try {
    parsed = parser.parse(xml) as RssFeedShape;
  } catch (error) {
    throw new Error(`RSS 解析失败:${error instanceof Error ? error.message : String(error)}`);
  }
  const rssItems = asArray(parsed.rss?.channel?.item);
  const atomEntries = asArray(parsed.feed?.entry);
  const items: HotboardItem[] = [
    ...rssItems.map((entry) => ({ entry, url: entryLink(entry), id: entry.guid })),
    ...atomEntries.map((entry) => ({ entry, url: entryLink(entry), id: entry.id })),
  ].flatMap(({ entry, url, id }) => {
    const title = typeof entry.title === "string" ? entry.title.trim() : "";
    const link = typeof url === "string" ? url : undefined;
    if (!title || !link) return [];
    const summary = typeof entry.description === "string" ? entry.description.replace(/<[^>]+>/gu, "").trim() : undefined;
    return [{
      id: typeof id === "string" && id ? id : link,
      title,
      url: link,
      ...(summary ? { summary: summary.slice(0, 200) } : {}),
    }];
  }).slice(0, limit);
  if (items.length === 0) throw new Error(`RSS 源未解析到条目:${url}`);
  return items;
}
