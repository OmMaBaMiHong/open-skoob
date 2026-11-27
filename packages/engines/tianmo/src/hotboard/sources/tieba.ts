import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface TiebaTopicListResponse {
  data: {
    bang_topic: {
      topic_list: ReadonlyArray<{ topic_id: string; topic_name: string; topic_url: string }>;
    };
  };
}

/** 百度贴吧热议:热议话题榜接口。 */
export const tiebaHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<TiebaTopicListResponse>(
    "https://tieba.baidu.com/hottopic/browse/topicList",
    { referer: "https://tieba.baidu.com/hottopic/browse/hottopic" },
  );
  const list = payload.data?.bang_topic?.topic_list ?? [];
  if (list.length === 0) throw new Error("贴吧热议未返回可用话题");
  return list.map((item) => ({
    id: item.topic_id,
    title: item.topic_name,
    url: item.topic_url,
  }));
};
