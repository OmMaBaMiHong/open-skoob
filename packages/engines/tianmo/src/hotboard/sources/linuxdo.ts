// LINUX DO 热帖:Discourse top/daily.json 日榜接口,过滤隐藏/归档/置顶帖(对应 newsnow linuxdo-hot 源)。
import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface LinuxDoTopicsResponse {
  topic_list?: {
    topics?: ReadonlyArray<{
      id: number;
      title: string;
      visible: boolean;
      archived: boolean;
      pinned: boolean;
    }>;
  };
}

export const linuxdoHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<LinuxDoTopicsResponse>("https://linux.do/top/daily.json");
  const topics = (payload.topic_list?.topics ?? []).filter(
    (topic) => topic.visible && !topic.archived && !topic.pinned,
  );
  if (topics.length === 0) throw new Error("LINUX DO 热帖未返回可用条目");
  return topics.map((topic) => ({
    id: String(topic.id),
    title: topic.title,
    url: `https://linux.do/t/topic/${topic.id}`,
  }));
};
