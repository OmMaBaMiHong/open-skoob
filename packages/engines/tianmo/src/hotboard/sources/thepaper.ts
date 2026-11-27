import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface ThepaperSidebarResponse {
  data: {
    hotNews: ReadonlyArray<{ contId: string; name: string }>;
  };
}

/** 澎湃新闻:首页右侧热榜接口。 */
export const thepaperHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<ThepaperSidebarResponse>(
    "https://cache.thepaper.cn/contentapi/wwwIndex/rightSidebar",
  );
  const list = payload.data?.hotNews ?? [];
  if (list.length === 0) throw new Error("澎湃热榜未返回可用条目");
  return list.map((item) => ({
    id: item.contId,
    title: item.name,
    url: `https://www.thepaper.cn/newsDetail_forward_${item.contId}`,
    mobileUrl: `https://m.thepaper.cn/newsDetail_forward_${item.contId}`,
  }));
};
