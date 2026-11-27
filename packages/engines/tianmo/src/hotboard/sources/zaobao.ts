// 联合早报(早报网)实时页:GB2312 编码 HTML,原生 fetch 取字节后 iconv-lite 解码再解析。
import { Buffer } from "node:buffer";
import * as cheerio from "cheerio";
import iconv from "iconv-lite";
import type { HotboardItem } from "../types.js";

const PAGE_URL = "https://www.zaochenbao.com/realtime/";
const BASE_URL = "https://www.zaochenbao.com";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const TIMEOUT_MS = 10_000;

export const zaobaoHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  // fetchHotboardText 拿不到原始字节,GB2312 页面需自行 fetch + arrayBuffer + iconv 解码。
  const response = await fetch(PAGE_URL, {
    headers: {
      "user-agent": USER_AGENT,
      "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "zh-CN,zh;q=0.9",
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${body.slice(0, 200)}`);
  }
  const html = iconv.decode(Buffer.from(await response.arrayBuffer()), "gb2312");
  const $ = cheerio.load(html);
  const items: HotboardItem[] = [];
  $("div.list-block>a.item").each((_, element) => {
    const $item = $(element);
    const href = $item.attr("href");
    const title = $item.find(".eps").text().trim();
    if (!href || !title) return;
    items.push({ id: href, title, url: `${BASE_URL}${href}` });
  });
  if (items.length === 0) throw new Error("联合早报未返回可用条目");
  return items;
};
