import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface WallstreetcnHotResponse {
  data: {
    day_items: ReadonlyArray<{
      id: number;
      title?: string;
      uri: string;
    }>;
  };
}

/** 华尔街见闻热文:articles/hot 接口。 */
export const wallstreetcnHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<WallstreetcnHotResponse>(
    "https://api-one.wallstcn.com/apiv1/content/articles/hot?period=all",
  );
  const list = payload.data?.day_items ?? [];
  if (list.length === 0) throw new Error("华尔街见闻热文榜未返回可用条目");
  return list.map((item) => ({
    id: String(item.id),
    title: item.title ?? "",
    url: item.uri,
  })).filter((item) => item.title.length > 0);
};
