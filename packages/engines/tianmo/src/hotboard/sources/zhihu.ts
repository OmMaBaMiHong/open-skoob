import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface ZhihuHotListResponse {
  data: ReadonlyArray<{
    target: {
      title_area: { text: string };
      excerpt_area?: { text: string };
      metrics_area?: { text: string };
      link: { url: string };
    };
  }>;
}

/** 知乎热榜:官方 hot-list-web 接口,metrics_area.text 为「xxx 万热度」文案。 */
export const zhihuHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<ZhihuHotListResponse>(
    "https://www.zhihu.com/api/v3/feed/topstory/hot-list-web?limit=20&desktop=true",
    { referer: "https://www.zhihu.com/hot" },
  );
  const list = payload.data ?? [];
  if (list.length === 0) throw new Error("知乎热榜未返回可用条目");
  return list.map((entry) => ({
    id: entry.target.link.url.match(/(\d+)$/u)?.[1] ?? entry.target.link.url,
    title: entry.target.title_area.text,
    url: entry.target.link.url,
    ...(entry.target.metrics_area?.text ? { heatLabel: entry.target.metrics_area.text } : {}),
    ...(entry.target.excerpt_area?.text ? { summary: entry.target.excerpt_area.text } : {}),
  }));
};
