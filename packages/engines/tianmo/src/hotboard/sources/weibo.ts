import type { HotboardItem } from "../types.js";
import { fetchHotboardJson, parseHotboardNumber } from "../http.js";

interface WeiboHotBandResponse {
  ok?: number;
  http_code?: number;
  data?: {
    band_list?: WeiboHotItem[];
    realtime?: WeiboHotItem[];
  };
  error?: string;
}

interface WeiboHotItem {
  note?: string;
  num?: number;
  rank?: number;
  word?: string;
  word_scheme?: string;
}

const PRIMARY_URL = "https://weibo.com/ajax/statuses/hot_band?sid=v_weibopro&category=all&page=1&count=50";
const FALLBACK_URL = "https://weibo.com/ajax/side/hotSearch";

const HEADERS = {
  referer: "https://weibo.com/hot/search",
  "x-requested-with": "XMLHttpRequest",
};

/**
 * 微博热搜:hot_band 主接口 + hotSearch 降级(方案来自 hotspot-tracking-system,
 * 无需 Cookie;newsnow 版本硬编码游客 Cookie,长期不可维护)。
 */
export const weiboHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const attempts: ReadonlyArray<{ url: string; listKey: "band_list" | "realtime" }> = [
    { url: PRIMARY_URL, listKey: "band_list" },
    { url: FALLBACK_URL, listKey: "realtime" },
  ];
  const errors: string[] = [];
  for (const attempt of attempts) {
    try {
      const payload = await fetchHotboardJson<WeiboHotBandResponse>(attempt.url, HEADERS);
      if (payload.ok !== 1 || payload.error) {
        throw new Error(payload.error ?? String(payload.http_code ?? "unknown"));
      }
      const list = payload.data?.[attempt.listKey] ?? [];
      if (list.length === 0) throw new Error(`${attempt.url}: empty ${attempt.listKey}`);
      return list.map((item) => {
        const title = item.word ?? item.note ?? "";
        const query = item.word_scheme ?? title;
        return {
          id: query,
          title,
          url: `https://s.weibo.com/weibo?q=${encodeURIComponent(query)}`,
          ...(parseHotboardNumber(item.num) !== undefined ? { heat: parseHotboardNumber(item.num) } : {}),
        };
      });
    } catch (error) {
      errors.push(`${attempt.url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`微博热搜接口全部失败:${errors.join(" | ")}`);
};
