import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface JuejinRankResponse {
  data: ReadonlyArray<{
    content: { title: string; content_id: string };
  }>;
}

/** 稀土掘金热榜:article_rank 接口。 */
export const juejinHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<JuejinRankResponse>(
    "https://api.juejin.cn/content_api/v1/content/article_rank?category_id=1&type=hot&spider=0",
    { referer: "https://juejin.cn/" },
  );
  const list = payload.data ?? [];
  if (list.length === 0) throw new Error("掘金热榜未返回可用条目");
  return list.map((entry) => ({
    id: entry.content.content_id,
    title: entry.content.title,
    url: `https://juejin.cn/post/${entry.content.content_id}`,
  }));
};
