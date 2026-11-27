// AIHOT 资讯:优先官方 JSON 接口(带专用 UA),空数据/异常降级官方 RSS。
import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";
import { fetchHotboardRss } from "../rss.js";

const API_URL = "https://aihot.virxact.com/api/public/items?mode=all&take=30";
const FEED_URL = "https://aihot.virxact.com/feed/all.xml";

interface AIHotItem {
  id?: string;
  title?: string;
  url?: string;
  source?: string;
  summary?: string | null;
  category?: string | null;
}

interface AIHotResponse {
  items?: ReadonlyArray<AIHotItem>;
}

export const aihotHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  try {
    const payload = await fetchHotboardJson<AIHotResponse>(API_URL, {
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 aihot-skill/0.2.0 newsnow/0.0.40",
    });
    const list = (payload.items ?? []).filter((item) => item.id && item.title && item.url);
    if (list.length === 0) return fetchHotboardRss(FEED_URL);
    return list.map((item) => ({
      id: item.id ?? "",
      title: item.title ?? "",
      url: item.url ?? "",
      ...(item.source || item.category
        ? { heatLabel: item.category ? `${item.source ?? ""} · ${item.category}` : item.source }
        : {}),
      ...(item.summary ? { summary: item.summary } : {}),
    }));
  } catch {
    return fetchHotboardRss(FEED_URL);
  }
};
