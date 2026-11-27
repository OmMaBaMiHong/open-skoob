// 少数派热文:官方 tag/page 接口按「热门文章」标签取 30 条。
import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface SspaiTagPageResponse {
  data?: ReadonlyArray<{ id: number; title: string }>;
}

export const sspaiHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const url = `https://sspai.com/api/v1/article/tag/page/get?limit=30&offset=0&created_at=${Date.now()}&tag=%E7%83%AD%E9%97%A8%E6%96%87%E7%AB%A0&released=false`;
  const payload = await fetchHotboardJson<SspaiTagPageResponse>(url);
  const list = payload.data ?? [];
  if (list.length === 0) throw new Error("少数派热文未返回可用条目");
  return list.map((article) => ({
    id: String(article.id),
    title: article.title,
    url: `https://sspai.com/post/${article.id}`,
  }));
};
