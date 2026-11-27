// Solidot 资讯:官方 index.rss。
import type { HotboardItem } from "../types.js";
import { fetchHotboardRss } from "../rss.js";

export const solidotHotboard = async (): Promise<ReadonlyArray<HotboardItem>> =>
  fetchHotboardRss("https://www.solidot.org/index.rss");
