/**
 * 起点中文网榜（fiction 策略）：移动端 SSR pageContext（上游 story-long-scan 同源方案，
 * 免浏览器、规避 PC 站风控页）。付费平台口径：月票/畅销=付费认可度，签约/公众新书=新风向。
 */
import type { HotboardItem } from "../../types.js";
import { novelItem } from "./template.js";

/** iPhone 移动端 UA + identity 编码（对齐上游 MOBILE_HEADERS）。 */
const MOBILE_HEADERS = {
  "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
  "accept-encoding": "identity",
};

/** 榜单定义（上游 RANK_TYPES 的移动端路径）。 */
export const QIDIAN_RANKS = {
  yuepiao: { name: "起点中文网·月票榜", path: "/rank/yuepiao/" },
  hotsales: { name: "起点中文网·畅销榜", path: "/rank/hotsales/" },
  sign: { name: "起点中文网·签约作者新书榜", path: "/rank/sign/" },
  newbook: { name: "起点中文网·公众作者新书榜", path: "/rank/newbook/" },
} as const;

export type QidianRankKey = keyof typeof QIDIAN_RANKS;

interface QidianRecord {
  readonly bName?: string;
  readonly bAuth?: string;
  readonly bid?: string | number;
  readonly cat?: string;
  readonly subCat?: string;
  readonly cnt?: string;
  readonly rankCnt?: string;
  readonly rankNum?: number;
  readonly desc?: string;
}

interface QidianPageContext {
  readonly pageContext?: {
    readonly pageProps?: { readonly pageData?: { readonly records?: ReadonlyArray<QidianRecord> } };
  };
}

async function fetchQidianRank(path: string, boardLabel: string): Promise<ReadonlyArray<HotboardItem>> {
  const response = await fetch(`https://m.qidian.com${path}`, {
    headers: MOBILE_HEADERS,
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`起点${boardLabel} HTTP ${response.status}`);
  const html = await response.text();
  const match = html.match(/<script[^>]+id=["']vite-plugin-ssr_pageContext["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match) throw new Error(`起点${boardLabel}页面缺少 pageContext 数据块`);
  let payload: QidianPageContext;
  try {
    payload = JSON.parse(match[1]!) as QidianPageContext;
  } catch (error) {
    throw new Error(`起点${boardLabel} pageContext 解析失败: ${error instanceof Error ? error.message : String(error)}`);
  }
  const records = payload.pageContext?.pageProps?.pageData?.records ?? [];
  const books = records.filter((record) => record.bName);
  if (books.length === 0) throw new Error(`起点${boardLabel}未解析到书目`);
  return books.map((record) => {
    const bid = String(record.bid ?? "");
    const category = [record.cat, record.subCat].filter(Boolean).join("·") || undefined;
    const metric = [record.cnt, record.rankCnt ? `榜单值 ${record.rankCnt}` : ""].filter(Boolean).join(" · ");
    return novelItem({
      id: `qidian-${bid || record.bName!}`,
      title: record.bName!,
      url: bid ? `https://m.qidian.com/book/${bid}/` : `https://m.qidian.com${path}`,
      author: record.bAuth || undefined,
      coverUrl: [...html.matchAll(/(?:https?:)?\/\/bookcover\.yuewen\.com\/qdbimg\/\d+\/(\d+)\/\d+/g)]
        .filter(match => match[1] === bid).map(match => match[0].startsWith("//") ? `https:${match[0]}` : match[0])[0],
      category,
      ...(metric ? { metricLabel: metric } : {}),
      ...(record.desc ? { intro: record.desc } : {}),
    });
  });
}

/** 指定榜单键的采集策略（registry 按 key 注册成独立的板）。 */
export const qidianFictionBoard = (key: QidianRankKey): (() => Promise<ReadonlyArray<HotboardItem>>) =>
  () => fetchQidianRank(QIDIAN_RANKS[key].path, QIDIAN_RANKS[key].name);
