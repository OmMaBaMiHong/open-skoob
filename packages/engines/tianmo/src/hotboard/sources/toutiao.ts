import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface ToutiaoHotBoardResponse {
  data: ReadonlyArray<{
    ClusterIdStr: string;
    Title: string;
    HotValue?: string;
  }>;
}

/** 今日头条热榜:hot-board 公开接口。 */
export const toutiaoHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<ToutiaoHotBoardResponse>(
    "https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc",
    { referer: "https://www.toutiao.com/" },
  );
  const list = payload.data ?? [];
  if (list.length === 0) throw new Error("今日头条热榜未返回可用条目");
  return list.map((item) => ({
    id: item.ClusterIdStr,
    title: item.Title,
    url: `https://www.toutiao.com/trending/${item.ClusterIdStr}/`,
    ...(item.HotValue ? { heatLabel: item.HotValue } : {}),
  }));
};
