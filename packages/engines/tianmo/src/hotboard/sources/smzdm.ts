// 什么值得买日报:post.smzdm.com 热门好价页 HTML,cheerio 提取条目标题链接(选择器移植自 newsnow smzdm 源)。
import * as cheerio from "cheerio";
import type { HotboardItem } from "../types.js";
import { fetchHotboardText } from "../http.js";

export const smzdmHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText("https://post.smzdm.com/hot_1/");
  const $ = cheerio.load(html);
  const items: HotboardItem[] = [];
  $("#feed-main-list .z-feed-title").each((_, element) => {
    const $link = $(element).find("a");
    const url = $link.attr("href");
    const title = $link.text().trim();
    if (!url || !title) return;
    items.push({ id: url, title, url });
  });
  if (items.length === 0) throw new Error("什么值得买日报未返回可用条目");
  return items;
};
