// Hacker News 热榜:首页 HTML 解析,分数取 score_<id> 节点文案。
import * as cheerio from "cheerio";
import type { HotboardItem } from "../types.js";
import { fetchHotboardText } from "../http.js";

const BASE_URL = "https://news.ycombinator.com";

export const hackernewsHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText(BASE_URL);
  const $ = cheerio.load(html);
  const items: HotboardItem[] = [];
  $(".athing").each((_, element) => {
    const $row = $(element);
    const id = $row.attr("id");
    const title = $row.find(".titleline a").first().text().trim();
    if (!id || !title) return;
    const score = $(`#score_${id}`).text().trim();
    items.push({
      id,
      title,
      url: `${BASE_URL}/item?id=${id}`,
      ...(score ? { heatLabel: score } : {}),
    });
  });
  if (items.length === 0) throw new Error("Hacker News 热榜未返回可用条目");
  return items;
};
