import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface DouyinHotResponse {
  status_code?: number;
  status_msg?: string;
  data?: {
    word_list?: ReadonlyArray<{
      word?: string;
      hot_value?: number;
      sentence_id?: string;
      group_id?: string;
    }>;
  };
}

/** 抖音热点:aweme hot/search/list 公开接口(方案来自 hotspot-tracking-system,无需 Cookie)。 */
export const douyinHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<DouyinHotResponse>(
    "https://www.douyin.com/aweme/v1/web/hot/search/list/?device_platform=webapp&aid=6383&channel=channel_pc_web",
    { referer: "https://www.douyin.com/hot" },
  );
  if (payload.status_code && payload.status_code !== 0) {
    throw new Error(`抖音热点接口返回异常:${payload.status_code} ${payload.status_msg ?? ""}`);
  }
  const list = payload.data?.word_list ?? [];
  if (list.length === 0) throw new Error("抖音热点接口未返回 word_list 数据");
  return list.map((item) => {
    const word = item.word ?? "";
    return {
      id: item.sentence_id ?? item.group_id ?? word,
      title: word,
      url: `https://www.douyin.com/search/${encodeURIComponent(word)}?source=hot_search`,
      ...(typeof item.hot_value === "number" ? { heat: item.hot_value } : {}),
    };
  });
};
