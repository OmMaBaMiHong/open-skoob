import type { HotboardItem } from "../types.js";
import { fetchHotboardText } from "../http.js";

const TOPIC_PATTERN = /<li class="bbs-sl-web-post-body">[\s\S]*?<a href="(\/[^"]+?\.html)"[^>]*?class="p-title"[^>]*>([^<]+)<\/a>/gu;

/** 虎扑热帖:热榜页面 HTML 正则提取(条目结构移植自 newsnow hupu 源)。 */
export const hupuHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText("https://bbs.hupu.com/topic-daily-hot", {
    referer: "https://bbs.hupu.com/",
  });
  const items: HotboardItem[] = [];
  for (const match of html.matchAll(TOPIC_PATTERN)) {
    const path = match[1]!;
    items.push({
      id: path,
      title: match[2]!.trim(),
      url: `https://bbs.hupu.com${path}`,
    });
  }
  if (items.length === 0) throw new Error("虎扑热榜页面未解析到帖子");
  return items;
};
