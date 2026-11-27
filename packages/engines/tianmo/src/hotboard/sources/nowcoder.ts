// 牛客热帖:牛客 hot-search top-hot-pc JSON 接口,按条目 type 生成热帖/讨论区链接。
import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface NowcoderHotSearchResponse {
  data?: {
    result?: ReadonlyArray<{ id?: string; title?: string; type?: number; uuid?: string }>;
  };
}

export const nowcoderHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<NowcoderHotSearchResponse>(
    `https://gw-c.nowcoder.com/api/sparta/hot-search/top-hot-pc?size=20&_=${Date.now()}&t=`,
  );
  const items = (payload.data?.result ?? []).flatMap((entry): HotboardItem[] => {
    const title = entry.title ?? "";
    if (!title) return [];
    if (entry.type === 74 && entry.uuid) {
      return [{ id: entry.uuid, title, url: `https://www.nowcoder.com/feed/main/detail/${entry.uuid}` }];
    }
    if (entry.type === 0 && entry.id) {
      return [{ id: entry.id, title, url: `https://www.nowcoder.com/discuss/${entry.id}` }];
    }
    return [];
  });
  if (items.length === 0) throw new Error("牛客热帖未返回可用条目");
  return items;
};
