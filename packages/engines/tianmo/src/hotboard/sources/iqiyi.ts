// 爱奇艺热榜:mesh.if.iqiyi.com videoTab 热榜 JSON 接口(device 参数必填,需 www.iqiyi.com Referer)。
import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface IqiyiVideoInfo {
  entity_id?: number;
  title?: string;
  page_url?: string;
  desc?: string;
  description?: string;
  tag?: string;
}

interface IqiyiRankResponse {
  items?: ReadonlyArray<{
    video?: ReadonlyArray<{ data?: ReadonlyArray<IqiyiVideoInfo> }>;
  }>;
}

export const iqiyiHotRanklistHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<IqiyiRankResponse>(
    "https://mesh.if.iqiyi.com/portal/lw/v7/channel/card/videoTab?channelName=recommend&data_source=v7_rec_sec_hot_rank_list&tempId=85&count=30&block_id=hot_ranklist&device=14a4b5ba98e790dce6dc07482447cf48&from=webapp",
    { referer: "https://www.iqiyi.com" },
  );
  const entries = payload.items?.[0]?.video?.[0]?.data ?? [];
  const items = entries.flatMap((entry): HotboardItem[] => {
    const title = entry.title ?? "";
    if (!title || !entry.page_url || entry.entity_id === undefined) return [];
    const summary = entry.desc ?? entry.description;
    return [{
      id: String(entry.entity_id),
      title,
      url: entry.page_url,
      ...(summary ? { summary } : {}),
    }];
  });
  if (items.length === 0) throw new Error("爱奇艺热榜未返回可用条目");
  return items;
};
