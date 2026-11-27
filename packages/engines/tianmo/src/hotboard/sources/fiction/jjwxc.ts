/**
 * 晋江文学城榜（fiction 策略）：topten.php 列表（gb18030）+ onebook.php 详情补采
 * 核心指标（itemprop 微数据：收藏/营养液/积分/字数/状态，公开数据无需登录）——
 * 上游 story-long-scan 的两步走方案。女频口径：收藏/营养液是核心指标。
 * 控量：列表全量解析，仅前 DETAIL_LIMIT 本补详情（每 2 小时一轮，避免全站逐本请求）。
 */
import type { HotboardItem } from "../../types.js";
import { fetchHotboardBuffer, novelItem } from "./template.js";

/** 收入金榜（orderstr=12，上游默认组合）。 */
const TOPTEN_URL = "https://www.jjwxc.net/topten.php?orderstr=12&t=0";
const ONEBOOK_URL = "https://www.jjwxc.net/onebook.php?novelid=";
/** 详情补采上限。 */
const DETAIL_LIMIT = 30;
const GB18030 = "gb18030";

interface JjwxcDetail {
  collected?: string;
  nutrition?: string;
  score?: string;
  wordCount?: string;
  status?: string;
}

function decodeGb18030(buffer: ArrayBuffer): string {
  return new TextDecoder(GB18030).decode(buffer);
}

/** 列表页解出 (novelid, 书名)，保持文档顺序（即频道分组顺序），按 novelid 去重。 */
function parseTopten(html: string): ReadonlyArray<{ novelid: string; title: string }> {
  const books = new Map<string, string>();
  const pattern = /onebook\.php\?novelid=(\d+)[^>]*>([^<]+)</gu;
  for (const match of html.matchAll(pattern)) {
    const novelid = match[1]!;
    const title = match[2]!.trim();
    // 霸王票记录是「X 向《书名》投了 Y」形态，书名 anchor 不带作者上下文，靠去重 + 非空过滤。
    if (!title || title.length > 40 || books.has(novelid)) continue;
    books.set(novelid, title);
  }
  return [...books.entries()].map(([novelid, title]) => ({ novelid, title }));
}

/** 详情页 itemprop 微数据补采（并发受限）。 */
async function fetchDetail(novelid: string): Promise<JjwxcDetail> {
  const buffer = await fetchHotboardBuffer(`${ONEBOOK_URL}${novelid}`);
  const html = decodeGb18030(buffer);
  const prop = (name: string): string | undefined =>
    html.match(new RegExp(`itemprop="${name}"[^>]*>([^<]*)<`))?.[1]?.trim() || undefined;
  return {
    collected: prop("novelcollected") ?? prop("collectedCount"),
    nutrition: prop("nutritionCount"),
    score: prop("novelscore") ?? prop("scoreCount"),
    wordCount: prop("novelSize") ?? prop("wordCount"),
    status: html.match(/itemprop="updataStatus"[^>]*>\s*([^<\s]{1,6})/)?.[1]?.trim()
      ?? html.match(/(连载中|已完结|完结)/u)?.[1],
  };
}

async function mapWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<ReadonlyArray<R>> {
  const results: R[] = [];
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index]!);
    }
  });
  await Promise.all(runners);
  return results;
}

export const jjwxcFictionBoard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const buffer = await fetchHotboardBuffer(TOPTEN_URL);
  const html = decodeGb18030(buffer);
  const books = parseTopten(html);
  if (books.length === 0) throw new Error("晋江金榜未解析到书目");

  const details = await mapWithConcurrency(books.slice(0, DETAIL_LIMIT), 5, async (book) => {
    try {
      return await fetchDetail(book.novelid);
    } catch {
      return {} as JjwxcDetail;
    }
  });

  return books.map((book, index) => {
    const detail = details[index] ?? {};
    const metrics = [
      detail.collected ? `${detail.collected}收藏` : "",
      detail.nutrition ? `${detail.nutrition}营养液` : "",
      detail.score ? `${detail.score}积分` : "",
    ].filter(Boolean);
    return novelItem({
      id: `jjwxc-${book.novelid}`,
      title: book.title,
      url: `${ONEBOOK_URL}${book.novelid}`,
      status: detail.status,
      ...(detail.wordCount ? { wordCount: `${detail.wordCount}字` } : {}),
      ...(metrics.length > 0 ? { metricLabel: metrics.join(" · "), heat: Number.parseInt((detail.collected ?? "0").replace(/,/g, ""), 10) || undefined } : {}),
    });
  });
};
