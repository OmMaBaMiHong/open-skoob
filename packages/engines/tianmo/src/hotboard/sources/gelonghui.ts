// 格隆汇资讯:www.gelonghui.com/news 列表页 HTML 提取(.article-content 选择器),移植自 newsnow gelonghui 源。
import * as cheerio from "cheerio";
import type { HotboardItem } from "../types.js";
import { fetchHotboardText } from "../http.js";

const BASE_URL = "https://www.gelonghui.com";

/** 格隆汇资讯列表(原源还解析相对时间,HotboardItem 无该字段,此处只保留标题与链接)。 */
export const gelonghuiHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText(`${BASE_URL}/news/`);
  const $ = cheerio.load(html);
  const items: HotboardItem[] = [];
  $(".article-content").each((_, element) => {
    const anchor = $(element).find(".detail-right>a");
    const path = anchor.attr("href");
    const title = anchor.find("h2").text().trim();
    if (!path || !title) return;
    items.push({
      id: path,
      title,
      url: `${BASE_URL}${path}`,
    });
  });
  if (items.length === 0) throw new Error("格隆汇资讯未返回可用条目");
  return items;
};
