// 雪球热股榜:先用浏览器 UA 请求 xueqiu.com/hq 探测 Set-Cookie,再带 Cookie 调 stock.xueqiu.com 热股接口,移植自 newsnow xueqiu 源。
import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface XueqiuStockResponse {
  data: {
    items: ReadonlyArray<{
      code: string;
      name: string;
      percent: number;
      exchange: string;
      /** 1 表示广告位。 */
      ad: number;
    }>;
  };
}

const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const TIMEOUT_MS = 10_000;

/** 原生 fetch 探测首页 Cookie(http.ts 未导出原始 fetch,且探测请求需独立处理响应头)。 */
async function fetchXueqiuCookie(): Promise<string> {
  const response = await fetch("https://xueqiu.com/hq", {
    headers: { "user-agent": BROWSER_UA },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return response.headers.getSetCookie().join("; ");
}

/** 雪球热股榜:percent/exchange 拼为原生热度文案,广告股(ad=1)过滤。 */
export const xueqiuHotstockHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const cookie = await fetchXueqiuCookie();
  const payload = await fetchHotboardJson<XueqiuStockResponse>(
    "https://stock.xueqiu.com/v5/stock/hot_stock/list.json?size=30&_type=10&type=10",
    { cookie },
  );
  const list = (payload.data?.items ?? []).filter((item) => !item.ad);
  if (list.length === 0) throw new Error("雪球热股榜未返回可用条目");
  return list.map((item) => ({
    id: item.code,
    title: item.name,
    url: `https://xueqiu.com/s/${item.code}`,
    heatLabel: `${item.percent}% ${item.exchange}`,
  }));
};
