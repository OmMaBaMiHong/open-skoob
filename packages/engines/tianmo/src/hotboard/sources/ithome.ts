import * as cheerio from "cheerio";
import type { HotboardItem } from "../types.js";
import { fetchHotboardText } from "../http.js";

const AD_URL_PATTERN = /lapin/u;
const AD_TITLE_WORDS = ["神券", "优惠", "补贴", "京东"];

/** IT之家:资讯列表页 HTML 提取(选择器与广告过滤规则移植自 newsnow ithome 源)。 */
export const ithomeHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText("https://www.ithome.com/list/", {
    referer: "https://www.ithome.com/",
  });
  const $ = cheerio.load(html);
  const items: HotboardItem[] = [];
  $("#list > div.fl > ul > li").each((_, element) => {
    const $element = $(element);
    const url = $element.find("a.t").attr("href");
    const title = $element.find("a.t").text().trim();
    if (!url || !title) return;
    const isAd = AD_URL_PATTERN.test(url) || AD_TITLE_WORDS.some((word) => title.includes(word));
    if (!isAd) items.push({ id: url, title, url });
  });
  if (items.length === 0) throw new Error("IT之家列表页未解析到资讯");
  return items;
};
