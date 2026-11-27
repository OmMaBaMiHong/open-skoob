// 法布财经快讯:www.fastbull.com/cn/express-news 快讯列表 HTML 提取(【】括号标题抽取),移植自 newsnow fastbull express 源。
import * as cheerio from "cheerio";
import type { HotboardItem } from "../types.js";
import { fetchHotboardText } from "../http.js";

const BASE_URL = "https://www.fastbull.com";

/** 法布财经快讯(data-href/data-id 取详情链接;括号标题过短时回退原文)。 */
export const fastbullFlashHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText(`${BASE_URL}/cn/express-news`);
  const $ = cheerio.load(html);
  const items: HotboardItem[] = [];
  $(".content-list.news-list").each((_, element) => {
    const $element = $(element);
    const href = $element.find("[data-href]").attr("data-href") || $element.find("[data-id]").attr("data-id");
    const titleText = $element.find(".title_name").text().trim();
    const bracketTitle = titleText.match(/【(.+)】/u)?.[1];
    const title = bracketTitle && bracketTitle.length >= 4 ? bracketTitle : titleText;
    if (!href || !title) return;
    const pathname = href.startsWith("/") ? href : `/cn/fastshort/${href}`;
    items.push({
      id: href,
      title,
      url: `${BASE_URL}${pathname}`,
    });
  });
  if (items.length === 0) throw new Error("法布财经快讯未返回可用条目");
  return items;
};
