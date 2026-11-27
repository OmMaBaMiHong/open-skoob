// 靠谱新闻:首页 article 卡片 HTML 解析,按 /story/ 链接去重,来源与摘要映射到 heatLabel/summary。
import * as cheerio from "cheerio";
import type { HotboardItem } from "../types.js";
import { fetchHotboardText } from "../http.js";

const BASE_URL = "https://kaopu.news";

export const kaopuHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText(BASE_URL);
  const $ = cheerio.load(html);
  const items: HotboardItem[] = [];
  const seen = new Set<string>();
  $("article").each((_, element) => {
    const $article = $(element);
    const href = $article.find("a[href^=\"/story/\"]").first().attr("href");
    const title = $article.find("h2").first().text().trim();
    if (!href || !title || seen.has(href)) return;
    seen.add(href);
    const description = $article.find("p").first().text().trim();
    const source = $article.find(".story-provenance").first().text().trim();
    items.push({
      id: href,
      title,
      url: new URL(href, BASE_URL).toString(),
      ...(description ? { summary: description } : {}),
      ...(source ? { heatLabel: source } : {}),
    });
  });
  if (items.length === 0) throw new Error("靠谱新闻未返回可用条目");
  return items;
};
