// FreeBuf 资讯:www.freebuf.com/feed RSS 订阅源解析。
import type { HotboardItem } from "../types.js";
import { fetchHotboardRss } from "../rss.js";

export const freebufHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  return await fetchHotboardRss("https://www.freebuf.com/feed");
};
