// GitHub Trending(今日):trending 页 HTML 解析,星标数取 stargazers 链接文案。
import * as cheerio from "cheerio";
import type { HotboardItem } from "../types.js";
import { fetchHotboardText, parseHotboardNumber } from "../http.js";

const BASE_URL = "https://github.com";

export const githubTrendingTodayHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText(`${BASE_URL}/trending?spoken_language_code=`);
  const $ = cheerio.load(html);
  const items: HotboardItem[] = [];
  $("main .Box div[data-hpc] > article").each((_, element) => {
    const $article = $(element);
    const $link = $article.find(">h2 a");
    const href = $link.attr("href");
    const title = $link.text().replace(/\n+/g, "").trim();
    if (!href || !title) return;
    const star = $article.find("[href$=stargazers]").text().replace(/\s+/g, "").trim();
    const description = $article.find(">p").text().replace(/\n+/g, "").trim();
    const heat = parseHotboardNumber(star);
    items.push({
      id: href,
      title,
      url: `${BASE_URL}${href}`,
      ...(star ? { heatLabel: `✰ ${star}` } : {}),
      ...(heat !== undefined ? { heat } : {}),
      ...(description ? { summary: description } : {}),
    });
  });
  if (items.length === 0) throw new Error("GitHub Trending 未返回可用条目");
  return items;
};
