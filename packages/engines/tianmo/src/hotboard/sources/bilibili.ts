import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface BilibiliHotwordResponse {
  code: number;
  list: ReadonlyArray<{
    keyword: string;
    show_name: string;
    icon?: string;
    pos?: number;
  }>;
}

/** 哔哩哔哩热搜:hotword 搜索热词接口。 */
export const bilibiliHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<BilibiliHotwordResponse>(
    "https://s.search.bilibili.com/main/hotword?limit=30",
    { referer: "https://www.bilibili.com/" },
  );
  const list = payload.list ?? [];
  if (list.length === 0) throw new Error("哔哩哔哩热搜未返回可用热词");
  return list.map((item) => ({
    id: item.keyword,
    title: item.show_name || item.keyword,
    url: `https://search.bilibili.com/all?keyword=${encodeURIComponent(item.keyword)}`,
  }));
};

interface BilibiliVideoRankResponse {
  code: number;
  data: {
    list: ReadonlyArray<{
      bvid: string;
      title: string;
      owner: { name: string };
      stat: { view: number; like: number };
    }>;
  };
}

async function fetchBilibiliVideoBoard(url: string, label: string): Promise<ReadonlyArray<HotboardItem>> {
  const payload = await fetchHotboardJson<BilibiliVideoRankResponse>(url, { referer: "https://www.bilibili.com/" });
  const list = payload.data?.list ?? [];
  if (list.length === 0) throw new Error(`${label}未返回可用条目`);
  return list.map((video) => ({
    id: video.bvid,
    title: video.title,
    url: `https://www.bilibili.com/video/${video.bvid}`,
    heat: video.stat.view,
    heatLabel: `${video.owner.name} · ${formatView(video.stat.view)}观看`,
  }));
}

/** 哔哩哔哩热门视频:popular 接口。 */
export const bilibiliHotVideoHotboard = (): Promise<ReadonlyArray<HotboardItem>> =>
  fetchBilibiliVideoBoard("https://api.bilibili.com/x/web-interface/popular", "哔哩哔哩热门视频");

/** 哔哩哔哩排行榜:ranking/v2 接口。 */
export const bilibiliRankingHotboard = (): Promise<ReadonlyArray<HotboardItem>> =>
  fetchBilibiliVideoBoard("https://api.bilibili.com/x/web-interface/ranking/v2", "哔哩哔哩排行榜");

function formatView(value: number): string {
  return value >= 10_000 ? `${Math.floor(value / 10_000)}w+` : String(value);
}
