import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface TencentTagInfoResponse {
  data: {
    tabs: ReadonlyArray<{
      articleList: ReadonlyArray<{
        id: string;
        title: string;
        desc?: string;
        link_info: { url: string };
      }>;
    }>;
  };
}

/** 腾讯新闻:综合早报 tagId 聚合接口(需 news.qq.com Referer)。 */
export const tencentHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<TencentTagInfoResponse>(
    "https://i.news.qq.com/web_backend/v2/getTagInfo?tagId=aEWqxLtdgmQ%3D",
    { referer: "https://news.qq.com/" },
  );
  const list = payload.data?.tabs?.[0]?.articleList ?? [];
  if (list.length === 0) throw new Error("腾讯新闻热榜未返回可用条目");
  return list.map((item) => ({
    id: item.id,
    title: item.title,
    url: item.link_info?.url ?? "https://news.qq.com/",
    ...(item.desc ? { summary: item.desc } : {}),
  }));
};
