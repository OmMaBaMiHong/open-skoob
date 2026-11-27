// V2EX 分享热帖:聚合官方 JSON Feed(create/ideas/programmer/share 四个节点),按条目时间倒序。
import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface V2exFeedItem {
  id?: string;
  title?: string;
  url?: string;
  date_modified?: string;
  date_published?: string;
}

interface V2exFeedResponse {
  items?: ReadonlyArray<V2exFeedItem>;
}

export const v2exShareHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const feeds = await Promise.all(
    ["create", "ideas", "programmer", "share"].map((node) =>
      fetchHotboardJson<V2exFeedResponse>(`https://www.v2ex.com/feed/${node}.json`)),
  );
  const entries = feeds
    .flatMap((feed) => feed.items ?? [])
    .filter((item) => item.title && item.url)
    .map((item) => ({ item, updated: item.date_modified ?? item.date_published ?? "" }))
    .sort((left, right) => (left.updated < right.updated ? 1 : -1));
  if (entries.length === 0) throw new Error("V2EX 分享热帖未返回可用条目");
  return entries.map(({ item }) => ({
    id: item.id ?? item.url ?? "",
    title: item.title ?? "",
    url: item.url ?? "",
  }));
};
