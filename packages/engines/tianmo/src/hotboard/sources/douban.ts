import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface DoubanHotMovieResponse {
  items: ReadonlyArray<{
    id: string;
    title: string;
    card_subtitle: string;
  }>;
}

/** 豆瓣热门电影:rexxar recent_hot 接口(需 movie.douban.com Referer)。 */
export const doubanHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<DoubanHotMovieResponse>(
    "https://m.douban.com/rexxar/api/v2/subject/recent_hot/movie",
    {
      referer: "https://movie.douban.com/",
      accept: "application/json, text/plain, */*",
    },
  );
  const list = payload.items ?? [];
  if (list.length === 0) throw new Error("豆瓣热门电影未返回可用条目");
  return list.map((movie) => ({
    id: movie.id,
    title: movie.title,
    url: `https://movie.douban.com/subject/${movie.id}`,
    ...(movie.card_subtitle ? { heatLabel: movie.card_subtitle.split(" / ").slice(0, 3).join(" / ") } : {}),
  }));
};
