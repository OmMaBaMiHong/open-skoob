// 金十数据快讯:www.jin10.com/flash_newest.js 返回「var newest = [...]」式 JS,剥壳后 JSON 解析,移植自 newsnow jin10 源。
import type { HotboardItem } from "../types.js";
import { fetchHotboardText } from "../http.js";

interface Jin10Item {
  id: string;
  time: string;
  type: number;
  data: {
    pic?: string;
    title?: string;
    source?: string;
    content?: string;
    source_link?: string;
    vip_title?: string;
    lock?: boolean;
    vip_level?: number;
    vip_desc?: string;
  };
  important: number;
  tags: string[];
  channel?: number[];
  remark: unknown[];
}

/** 金十数据快讯(过滤空标题且 channel 含 5 的频道条目;【】外为标题、内文作摘要,重要快讯带 ✰ 标记)。 */
export const jin10Hotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const raw = await fetchHotboardText(`https://www.jin10.com/flash_newest.js?t=${Date.now()}`);
  const json = raw
    .replace(/^var\s+newest\s*=\s*/u, "")
    .replace(/;*$/u, "")
    .trim();
  const data = JSON.parse(json) as ReadonlyArray<Jin10Item>;
  const items = data
    .filter((entry) => (entry.data.title || entry.data.content) && !entry.channel?.includes(5))
    .map((entry) => {
      const text = (entry.data.title || entry.data.content)!.replace(/<\/?b>/gu, "");
      const [, bracketTitle, desc] = text.match(/^【([^】]*)】(.*)$/u) ?? [];
      return {
        id: entry.id,
        title: bracketTitle ?? text,
        url: `https://flash.jin10.com/detail/${entry.id}`,
        ...(desc ? { summary: desc } : {}),
        ...(entry.important ? { heatLabel: "✰" } : {}),
      };
    });
  if (items.length === 0) throw new Error("金十数据快讯未返回可用条目");
  return items;
};
