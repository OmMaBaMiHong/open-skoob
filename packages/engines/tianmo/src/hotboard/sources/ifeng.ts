// 凤凰网资讯:抓取凤凰网首页 HTML,提取 var allData 内嵌 JSON 中的 hotNews1 热新闻板块。
import type { HotboardItem } from "../types.js";
import { fetchHotboardText } from "../http.js";

interface IfengAllData {
  hotNews1?: ReadonlyArray<{ url?: string; title?: string }>;
}

const ALL_DATA_PATTERN = /var\s+allData\s*=\s*(\{[\s\S]*?\});/;

export const ifengHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText("https://www.ifeng.com/");
  const match = ALL_DATA_PATTERN.exec(html);
  if (!match?.[1]) throw new Error("凤凰网资讯未返回可用条目:页面缺少 allData 数据");
  const allData = JSON.parse(match[1]) as IfengAllData;
  const items = (allData.hotNews1 ?? []).flatMap((entry): HotboardItem[] => {
    if (!entry.url || !entry.title) return [];
    return [{ id: entry.url, title: entry.title, url: entry.url }];
  });
  if (items.length === 0) throw new Error("凤凰网资讯未返回可用条目");
  return items;
};
