/**
 * 短篇平台策略族（Openwrite story-short-scan 对齐：点众可公开抓，黑岩需登录态跳过）。
 * - 点众（ishugui.com/browse）：SSR HTML，按 /book/{id} anchor 聚合出
 *   书名+评分 / 简介 / 作者·标签·状态·字数 / 最新章节（上游 dz-browse-scraper 同口径）。
 * - 黑岩（manage.zhangwenpindu.cn）：必须登录态取 Bearer token，服务端不可行——
 *   注册位预留（fetch 直接抛错，采集轮标记失败跳过），上游同样标 SKIP。
 */
import type { HotboardItem } from "../../types.js";
import { fetchHotboardText } from "../../http.js";
import { novelItem } from "./template.js";

/** 点众书库页（男频 browse / 女频 browse/on3）。 */
const DIANZHONG_PAGES = [
  { url: "https://www.ishugui.com/browse", channel: "男频" },
  { url: "https://www.ishugui.com/browse/on3", channel: "女频" },
] as const;

interface DianzhongBook {
  readonly bookId: string;
  readonly coverUrl?: string;
  readonly title: string;
  readonly score?: string;
  readonly author?: string;
  readonly tag?: string;
  readonly status?: string;
  readonly words?: string;
  readonly update?: string;
  readonly intro?: string;
}

/** 服务端解析 SSR HTML：按 anchor 出现顺序聚合每本书的文本块。 */
function parseDianzhong(html: string): ReadonlyArray<DianzhongBook> {
  const covers = new Map<string, string>();
  for (const anchor of html.matchAll(/href="\/book\/(\d+)"[^>]*>([\s\S]*?)<\/a>/gu)) {
    const src = anchor[2]?.match(/<img[^>]+src="([^"]+)"/u)?.[1];
    if (src) covers.set(anchor[1]!, src.replace(/&amp;/g, "&"));
  }
  const anchors = [...html.matchAll(/href="(\/book\/\d+)"[^>]*>([\s\S]*?)<\/a>/gu)]
    .map((match) => ({
      href: match[1]!,
      text: match[2]!.replace(/<[^>]+>/gu, "").replace(/&nbsp;/gu, " ").trim(),
    }))
    .filter((anchor) => anchor.text.length > 0);
  const byBook = new Map<string, string[]>();
  for (const anchor of anchors) {
    const id = anchor.href.match(/\/book\/(\d+)/)?.[1];
    if (!id) continue;
    const texts = byBook.get(id) ?? [];
    texts.push(anchor.text);
    byBook.set(id, texts);
  }
  const books: DianzhongBook[] = [];
  for (const [bookId, texts] of byBook) {
    // 文本块次序：书名+评分 → 简介 → 作者·标签·状态·字数 → 最新章节。
    const titleBlock = texts.find((text) => /\d(?:\.\d+)?分$/u.test(text));
    const intro = texts.find((text) => text.length > 30 && text !== titleBlock);
    const meta = texts.find((text) => /^[^·]{1,20}·[^·]{1,20}·(完结|完本|连载)·\d+字$/u.test(text.replace(/\s+/gu, "")));
    const update = texts.find((text) => text.startsWith("最新章节"));
    if (!titleBlock) continue;
    const scoreMatch = titleBlock.match(/^(.+?)\s*(\d(?:\.\d+)?)分$/u);
    const metaParts = (meta ?? "").split("·").map((part) => part.trim());
    books.push({
      bookId,
      coverUrl: covers.get(bookId),
      title: scoreMatch?.[1]?.trim() ?? titleBlock,
      score: scoreMatch?.[2],
      author: metaParts[0] || undefined,
      tag: metaParts[1] || undefined,
      status: metaParts[2] || undefined,
      words: metaParts[3] || undefined,
      update: update?.replace(/^最新章节[:：]\s*/u, "").trim(),
      intro,
    });
  }
  return books;
}

export const dianzhongShortBoard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const items: HotboardItem[] = [];
  for (const page of DIANZHONG_PAGES) {
    const html = await fetchHotboardText(page.url);
    const books = parseDianzhong(html);
    for (const book of books) {
      items.push(novelItem({
        id: `dianzhong-${book.bookId}`,
        title: book.title,
        url: `https://www.ishugui.com/book/${book.bookId}`,
        author: book.author,
        coverUrl: book.coverUrl,
        category: page.channel,
        tags: book.tag,
        status: book.status,
        ...(book.words ? { wordCount: book.words } : {}),
        ...(book.score ? { metricLabel: `${book.score}分` } : {}),
        ...(book.intro ? { intro: book.intro } : {}),
        ...(book.update ? { update: book.update } : {}),
      }));
    }
  }
  if (items.length === 0) throw new Error("点众短篇未解析到书目");
  return items;
};

/**
 * 黑岩短篇：需要登录态（Cookie 提取 Bearer token），服务端采集不可行。
 * 注册位预留：抛错让采集轮把它标 failed 跳过，不影响其他板（上游同款 SKIP 原则）。
 */
export const heiyanShortBoard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  throw new Error("黑岩短篇需要登录态，服务端采集不可用（预留位，SKIP）");
};
