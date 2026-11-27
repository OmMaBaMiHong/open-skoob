// MKTNews 快讯:api.mktnews.net/api/flash 接口,需带 mktnews.net 的 Origin/Referer 头,移植自 newsnow mktnews 源。
import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface MktnewsReport {
  id: string;
  type: number;
  time: string;
  important: number;
  data: {
    content: string;
    pic: string;
    title: string;
  };
}

interface MktnewsFlashResponse {
  status: number;
  message: string;
  data: ReadonlyArray<MktnewsReport>;
}

/** MKTNews 快讯(title 缺失时从【】括号正文抽取,重要条目带 Important 标记,保持接口返回顺序)。 */
export const mktnewsFlashHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<MktnewsFlashResponse>("https://api.mktnews.net/api/flash?type=0&limit=50", {
    origin: "https://mktnews.net",
    referer: "https://mktnews.net/",
  });
  const list = payload.data ?? [];
  if (list.length === 0) throw new Error("MKTNews 快讯未返回可用条目");
  return list.map((item) => ({
    id: item.id,
    title: item.data.title || item.data.content.match(/^【([^】]*)】(.*)$/u)?.[1] || item.data.content,
    url: `https://mktnews.net/flashDetail.html?id=${item.id}`,
    summary: item.data.content,
    ...(item.important === 1 ? { heatLabel: "Important" } : {}),
  }));
};
