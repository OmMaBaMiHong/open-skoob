// 华尔街见闻快讯:api-one.wallstcn.com content/lives 实时快讯接口(title 为空时回退 content_text),移植自 newsnow wallstreetcn-quick 源。
import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface WallstreetcnLiveResponse {
  data: {
    items: ReadonlyArray<{
      id: number;
      title?: string;
      content_text: string;
      content_short: string;
      display_time: number;
      uri: string;
    }>;
  };
}

/** 华尔街见闻快讯(与既有 wallstreetcn 热文榜同平台、不同子榜,故独立成文件)。 */
export const wallstreetcnQuickHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<WallstreetcnLiveResponse>(
    "https://api-one.wallstcn.com/apiv1/content/lives?channel=global-channel&limit=30",
  );
  const list = payload.data?.items ?? [];
  if (list.length === 0) throw new Error("华尔街见闻快讯未返回可用条目");
  return list.map((item) => ({
    id: String(item.id),
    title: item.title || item.content_text,
    url: item.uri,
  }));
};
