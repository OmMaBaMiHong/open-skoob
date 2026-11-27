// 财联社热门榜:www.cls.cn v2/article/hot/list 接口,需按 Web 端规则计算 sign 签名(md5(SHA1(排序后参数))),移植自 newsnow cls 源。
import { createHash } from "node:crypto";
import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

interface ClsItem {
  id: number;
  title?: string;
  brief: string;
  shareurl: string;
  ctime: number;
  /** 1 表示广告。 */
  is_ad: number;
}

interface ClsHotResponse {
  data: ReadonlyArray<ClsItem>;
}

const BASE_PARAMS = {
  appName: "CailianpressWeb",
  os: "web",
  sv: "7.7.5",
} as const;

/** newsnow cls/utils.ts 的 getSearchParams:参数按 key 排序后追加 sign = md5(sha1(queryString))。 */
function buildClsUrl(path: string): string {
  const searchParams = new URLSearchParams({ ...BASE_PARAMS });
  searchParams.sort();
  const sha1Hex = createHash("sha1").update(searchParams.toString()).digest("hex");
  const sign = createHash("md5").update(sha1Hex).digest("hex");
  searchParams.append("sign", sign);
  return `https://www.cls.cn${path}?${searchParams.toString()}`;
}

/** 财联社热门榜(hot 子榜,原源未做 is_ad 过滤,保持一致)。 */
export const clsHotHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<ClsHotResponse>(buildClsUrl("/v2/article/hot/list"));
  const list = payload.data ?? [];
  if (list.length === 0) throw new Error("财联社热门榜未返回可用条目");
  return list.map((item) => ({
    id: String(item.id),
    title: item.title || item.brief,
    mobileUrl: item.shareurl,
    url: `https://www.cls.cn/detail/${item.id}`,
  }));
};
