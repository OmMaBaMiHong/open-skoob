// 快手热榜:抓取快手首页 HTML,从内嵌 window.__APOLLO_STATE__(Apollo 缓存)中提取 visionHotRank 热榜并过滤置顶条目。
import type { HotboardItem } from "../types.js";
import { fetchHotboardText } from "../http.js";

interface KuaishouApolloNode {
  id?: string;
  name?: string;
  tagType?: string;
  iconUrl?: string;
  items?: ReadonlyArray<{ id: string }>;
}

interface KuaishouApolloState {
  defaultClient: Readonly<Record<string, KuaishouApolloNode | undefined>> & {
    ROOT_QUERY: Readonly<Record<string, KuaishouApolloNode | undefined>>;
  };
}

const APOLLO_STATE_PATTERN = /window\.__APOLLO_STATE__\s*=\s*(\{.+?\});/;

export const kuaishouHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText("https://www.kuaishou.com/?isHome=1");
  const match = APOLLO_STATE_PATTERN.exec(html);
  if (!match?.[1]) throw new Error("快手热榜未返回可用条目:页面缺少 __APOLLO_STATE__ 数据");
  const state = JSON.parse(match[1]) as KuaishouApolloState;
  const hotRankId = state.defaultClient.ROOT_QUERY['visionHotRank({"page":"home"})']?.id;
  if (!hotRankId) throw new Error("快手热榜未返回可用条目:缺少 visionHotRank 节点");
  const items = state.defaultClient[hotRankId]?.items ?? [];
  const ranked = items.flatMap((item): HotboardItem[] => {
    const detail = state.defaultClient[item.id];
    const name = detail?.name ?? "";
    if (!name || detail?.tagType === "置顶") return [];
    return [{
      id: item.id.replace("VisionHotRankItem:", ""),
      title: name,
      url: `https://www.kuaishou.com/search/video?searchKey=${encodeURIComponent(name)}`,
    }];
  });
  if (ranked.length === 0) throw new Error("快手热榜未返回可用条目");
  return ranked;
};
