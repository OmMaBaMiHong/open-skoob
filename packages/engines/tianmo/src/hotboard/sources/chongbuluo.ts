// 虫部落热帖:虫部落论坛 Discuz 热帖导引页 HTML,cheerio 提取帖子表格(选择器移植自 newsnow chongbuluo 源)。
import * as cheerio from "cheerio";
import type { HotboardItem } from "../types.js";
import { fetchHotboardText } from "../http.js";

const BASE_URL = "https://www.chongbuluo.com/";

export const chongbuluoHotHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText(`${BASE_URL}forum.php?mod=guide&view=hot`);
  const $ = cheerio.load(html);
  const items: HotboardItem[] = [];
  $(".bmw table tr").each((_, element) => {
    const $row = $(element);
    const title = $row.find(".common .xst").text().trim();
    const href = $row.find(".common a").attr("href");
    if (!title || !href) return;
    const url = `${BASE_URL}${href}`;
    items.push({ id: url, url, title });
  });
  if (items.length === 0) throw new Error("虫部落热帖未返回可用条目");
  return items;
};
