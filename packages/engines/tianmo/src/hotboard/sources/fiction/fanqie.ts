/**
 * 番茄小说榜（fiction 策略）：fanqiesdk 排行 API，服务端直连免浏览器。
 * side_type=10 热门榜（阅读榜口径）、13 黑马榜（新书风向）——Openwrite 番茄维度：
 * 流量平台看在读/流量，题材取 category，标签热词取 category_v2。
 */
import type { HotboardItem } from "../../types.js";
import { fetchHotboardJson } from "../../http.js";
import { novelItem } from "./template.js";

interface FanqieRankItem {
  readonly book_id?: string;
  readonly book_name?: string;
  readonly thumb_url?: string;
  readonly author?: string;
  readonly category?: string;
  readonly category_v2?: string;
  readonly abstract?: string;
  readonly creation_status?: string;
  readonly word_number?: number | string;
  readonly read_count?: string | number;
  readonly hot?: number | string;
  readonly score?: string;
}

interface FanqieRankResponse {
  readonly code?: number;
  readonly data?: { readonly result?: ReadonlyArray<FanqieRankItem> };
}

/** 番茄 API 对普通 UA 也放行，但带浏览器头更稳。 */
const HEADERS = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  referer: "https://fanqienovel.com/",
};

async function fanqieRank(sideType: number, label: string): Promise<ReadonlyArray<HotboardItem>> {
  const url = `https://api-lf.fanqiesdk.com/api/novel/channel/homepage/rank/rank_list/v2/?aid=13&limit=50&offset=0&side_type=${sideType}`;
  const payload = await fetchHotboardJson<FanqieRankResponse>(url, HEADERS);
  const list = payload.data?.result ?? [];
  if (list.length === 0) throw new Error(`番茄${label}未返回数据`);
  return list
    .filter((item) => item.book_name)
    .map((item) => {
      const reads = typeof item.read_count === "string" ? Number.parseInt(item.read_count, 10) : item.read_count;
      const hot = typeof item.hot === "string" ? Number.parseFloat(item.hot) : item.hot;
      return novelItem({
        id: `fanqie-${item.book_id ?? item.book_name!}`,
        title: item.book_name!,
        url: item.book_id ? `https://fanqienovel.com/page/${item.book_id}` : "https://fanqienovel.com/rank",
        author: item.author || undefined,
        coverUrl: item.thumb_url,
        category: item.category || item.category_v2 || undefined,
        tags: item.category_v2 && item.category && item.category_v2 !== item.category ? item.category_v2 : undefined,
        status: item.creation_status || undefined,
        ...(item.word_number ? { wordCount: `${item.word_number}字` } : {}),
        ...(Number.isFinite(hot) && (hot as number) > 0 ? { heat: hot as number } : {}),
        ...(Number.isFinite(reads) && (reads as number) > 0 ? { metricLabel: `${reads}在读` } : {}),
        ...(item.abstract ? { intro: item.abstract } : {}),
        ...(item.score && item.score !== "0" ? { update: `评分 ${item.score}` } : {}),
        ...(item.score && Number.isFinite(Number(item.score)) && Number(item.score)>0 ? { rating:Number(item.score) } : {}),
      });
    });
}

/** 番茄热门榜（流量口径，阅读榜）。 */
export const fanqieFictionBoard = (): Promise<ReadonlyArray<HotboardItem>> => fanqieRank(10, "热门榜");

/** 番茄黑马榜（新书/上升信号）。 */
export const fanqieFictionBlackBoard = (): Promise<ReadonlyArray<HotboardItem>> => fanqieRank(13, "黑马榜");
