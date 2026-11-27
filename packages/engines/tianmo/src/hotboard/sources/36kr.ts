// 36氪人气榜:hot-list/renqi 当日榜单页 HTML 解析(需伪装 freebuf Referer,移植自 newsnow 36kr-renqi 源)。
import * as cheerio from "cheerio";
import type { HotboardItem } from "../types.js";
import { fetchHotboardText } from "../http.js";

function formatToday(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export const kr36Hotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const baseURL = "https://36kr.com";
  const html = await fetchHotboardText(`${baseURL}/hot-list/renqi/${formatToday()}/1`, {
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
    "referer": "https://www.freebuf.com/",
    "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
  });
  const $ = cheerio.load(html);
  const items: HotboardItem[] = [];
  $(".article-item-info").each((_, element) => {
    const $element = $(element);
    const $link = $element.find("a.article-item-title.weight-bold");
    const href = $link.attr("href") ?? "";
    const title = $link.text().trim();
    if (!href || !title) return;
    const description = $element.find("a.article-item-description.ellipsis-2").text().trim();
    const author = $element.find(".kr-flow-bar-author").text().trim();
    const hot = $element.find(".kr-flow-bar-hot span").text().trim();
    items.push({
      id: href.slice(3),
      title,
      url: href.startsWith("http") ? href : `${baseURL}${href}`,
      heatLabel: `${author}  |  ${hot}`,
      ...(description ? { summary: description } : {}),
    });
  });
  if (items.length === 0) throw new Error("36氪人气榜未返回可用条目");
  return items;
};
