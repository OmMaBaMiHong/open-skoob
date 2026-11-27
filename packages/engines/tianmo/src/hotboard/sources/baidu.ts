import type { HotboardItem } from "../types.js";
import { fetchHotboardText, parseHotboardNumber } from "../http.js";

interface BaiduBoardResponse {
  data: {
    cards: ReadonlyArray<{
      component?: string;
      content: ReadonlyArray<{
        isTop?: boolean;
        word: string;
        query?: string;
        rawUrl?: string;
        url?: string;
        appUrl?: string;
        desc?: string;
        hotScore?: string;
      }>;
    }>;
  };
}

/** 百度热搜:top.baidu.com 页面内嵌 SSR JSON(`<!--s-data:...-->`),取 component=hotList 卡片。 */
export const baiduHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText("https://top.baidu.com/board?tab=realtime", {
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    referer: "https://top.baidu.com/",
  });
  const jsonMatch = html.match(/<!--s-data:(.*?)-->/s);
  if (!jsonMatch) throw new Error("百度热搜页面缺少 s-data 数据块");
  const payload = JSON.parse(jsonMatch[1]!) as BaiduBoardResponse;
  const entries = payload.data.cards
    .find((card) => card.component === "hotList")?.content
    .filter((entry) => !entry.isTop) ?? [];
  if (entries.length === 0) throw new Error("百度热搜未解析到 hotList 数据");
  return entries.map((entry) => ({
    id: entry.query ?? entry.word,
    title: entry.word,
    url: entry.rawUrl ?? entry.url ?? entry.appUrl ?? "https://top.baidu.com/board?tab=realtime",
    ...(entry.desc ? { summary: entry.desc } : {}),
    ...(parseHotboardNumber(entry.hotScore) !== undefined ? { heat: parseHotboardNumber(entry.hotScore) } : {}),
  }));
};
