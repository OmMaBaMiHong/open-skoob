// 俄罗斯卫星通讯社中文:services/widget/lenta 挂件 HTML 解析(原源 CF 时走代理,此处直连)。
import * as cheerio from "cheerio";
import type { HotboardItem } from "../types.js";
import { fetchHotboardText } from "../http.js";

const BASE_URL = "https://sputniknews.cn";

export const sputniknewscnHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText(`${BASE_URL}/services/widget/lenta/`);
  const $ = cheerio.load(html);
  const items: HotboardItem[] = [];
  $(".lenta__item").each((_, element) => {
    const $item = $(element);
    const $link = $item.find("a");
    const href = $link.attr("href");
    const title = $link.find(".lenta__item-text").text().trim();
    if (!href || !title) return;
    items.push({ id: href, title, url: `${BASE_URL}${href}` });
  });
  if (items.length === 0) throw new Error("卫星通讯社中文未返回可用条目");
  return items;
};
