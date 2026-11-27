// 果核剥壳资讯:果核剥壳全站分类页 HTML,cheerio 提取文章循环列表的标题与摘要(选择器移植自 newsnow ghxi 源)。
import * as cheerio from "cheerio";
import type { HotboardItem } from "../types.js";
import { fetchHotboardText } from "../http.js";

export const ghxiHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText("https://www.ghxi.com/category/all");
  const $ = cheerio.load(html);
  const items: HotboardItem[] = [];
  $(".sec-panel .sec-panel-body .post-loop li").each((_, element) => {
    const $item = $(element);
    const title = $item.find(".item-content .item-title").text().trim();
    const url = $item.find(".item-content .item-title a").attr("href");
    const summary = $item.find(".item-content .item-excerpt").text().trim();
    if (!title || !url) return;
    items.push({
      id: url,
      title,
      url,
      ...(summary ? { summary } : {}),
    });
  });
  if (items.length === 0) throw new Error("果核剥壳资讯未返回可用条目");
  return items;
};
