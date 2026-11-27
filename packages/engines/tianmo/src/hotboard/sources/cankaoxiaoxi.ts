// 参考消息资讯:聚合 china.cankaoxiaoxi.com 中国/观点/国际三个频道 JSON,按发布时间倒序。
import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface CankaoxiaoxiListResponse {
  list?: ReadonlyArray<{
    data: {
      id: string;
      title: string;
      url: string;
      publishTime: string;
    };
  }>;
}

export const cankaoxiaoxiHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const channels = await Promise.all(
    ["zhongguo", "guandian", "gj"].map((channel) =>
      fetchHotboardJson<CankaoxiaoxiListResponse>(`http://china.cankaoxiaoxi.com/json/channel/${channel}/list.json`)),
  );
  const entries = channels
    .flatMap((response) => response.list ?? [])
    .filter((entry) => entry.data)
    .map((entry) => ({ entry, publishedAt: entry.data.publishTime ?? "" }))
    .sort((left, right) => (left.publishedAt < right.publishedAt ? 1 : -1));
  if (entries.length === 0) throw new Error("参考消息资讯未返回可用条目");
  return entries.map(({ entry }) => ({
    id: entry.data.id,
    title: entry.data.title,
    url: entry.data.url,
  }));
};
