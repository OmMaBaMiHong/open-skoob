/**
 * 七猫小说榜（fiction 策略）：qimao.com/paihang 的 Nuxt SSR 数据（window.__NUXT__
 * 函数式 payload），服务端直取免浏览器。男生榜 /paihang、女生榜 /paihang/girl；
 * 免费平台口径：热度（number+unit，万）为核心指标。
 * 大热/新书/完结的榜型切换是页面 JS 交互，服务端拿不到——只出男女频大热榜（如实约束）。
 */
import { execFile } from "node:child_process";
import type { HotboardItem } from "../../types.js";
import { novelItem } from "./template.js";

const DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/**
 * 七猫的 istio-envoy 响应头带 obs-fold 折叠（`x-envoy-upstream-service-time` 后跟
 * `\r\n content-security-policy…`），Node 的严格解析器（fetch/https）都按 RFC 7230
 * 拒收（"Unexpected whitespace after header value"）；curl 宽松可正常解析。
 * 这里用系统 curl 拉取（macOS/Linux 自带，免新增依赖），失败抛错由采集轮标坏板。
 */
function fetchViaCurl(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "curl",
      ["-s", "--max-time", "20", "--compressed",
        "-A", DESKTOP_UA,
        "-H", "accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        url],
      { maxBuffer: 8 * 1024 * 1024, timeout: 25_000 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`七猫 curl 拉取失败: ${error.message}${stderr ? ` ${stderr.slice(0, 120)}` : ""}`));
        else resolve(stdout);
      },
    );
  });
}

interface QimaoBook {
  readonly book_id?: string;
  readonly title?: string;
  readonly book_url?: string;
  readonly author?: string;
  readonly category1_name?: string;
  readonly category2_name?: string;
  readonly is_over?: unknown;
  readonly words_num?: string;
  readonly intro?: string;
  readonly latest_chapter_title?: string;
  readonly update_time?: string;
  /** 热度数值与单位（如 "132.6" + "万"）。 */
  readonly number?: string;
  readonly unit?: string;
  readonly is_new?: unknown;
}

/** NUXT 函数式 payload 求值（自包含数据函数，Node 直接 eval）。 */
function parseNuxtPayload(html: string, label: string): ReadonlyArray<QimaoBook> {
  const match = html.match(/window\.__NUXT__\s*=\s*([\s\S]*?)<\/script>/);
  if (!match) throw new Error(`七猫${label}页面缺少 __NUXT__ 数据块`);
  const expression = match[1]!.trim().replace(/;+$/u, "");
  let payload: unknown;
  try {
    payload = new Function(`return (${expression})`)();
  } catch (error) {
    throw new Error(`七猫${label} __NUXT__ 求值失败: ${error instanceof Error ? error.message : String(error)}`);
  }
  const fetchMap = (payload as { fetch?: Record<string, { listData?: ReadonlyArray<QimaoBook> }> }).fetch ?? {};
  for (const entry of Object.values(fetchMap)) {
    const list = entry?.listData;
    if (Array.isArray(list) && list.length > 0) return list;
  }
  throw new Error(`七猫${label}未解析到 listData`);
}

export const QIMAO_CHANNELS = {
  boy: { name: "七猫小说·男生大热榜", path: "/paihang" },
  girl: { name: "七猫小说·女生大热榜", path: "/paihang/girl" },
} as const;

export type QimaoChannelKey = keyof typeof QIMAO_CHANNELS;

async function fetchQimao(path: string, label: string): Promise<ReadonlyArray<HotboardItem>> {
  const html = await fetchViaCurl(`https://www.qimao.com${path}`);
  const covers = new Map<string, string>();
  for (const anchor of html.matchAll(/href="https:\/\/www\.qimao\.com\/shuku\/(\d+)\/"[^>]*>([\s\S]*?)<\/a>/gu)) {
    const src = anchor[2]?.match(/<img[^>]+src="([^"]+)"/u)?.[1];
    if (src) covers.set(anchor[1]!, src.replace(/&amp;/g, "&"));
  }
  const books = parseNuxtPayload(html, label).filter((book) => book.title);
  if (books.length === 0) throw new Error(`七猫${label}未解析到书目`);
  return books.map((book) => {
    const value = Number.parseFloat(book.number ?? "");
    const isWan = book.unit === "万";
    const heat = Number.isFinite(value) ? (isWan ? Math.round(value * 10_000) : Math.round(value)) : undefined;
    const category = book.category2_name || book.category1_name || undefined;
    return novelItem({
      id: `qimao-${book.book_id ?? book.title!}`,
      title: book.title!,
      url: book.book_url ?? `https://www.qimao.com${path}`,
      author: book.author || undefined,
      coverUrl: book.book_id ? covers.get(String(book.book_id)) : undefined,
      category,
      status: book.is_over ? "完结" : "连载",
      ...(book.words_num ? { wordCount: book.words_num } : {}),
      ...(heat !== undefined ? { heat } : {}),
      ...(book.number ? { metricLabel: `${book.number}${book.unit ?? ""}热度` } : {}),
      ...(book.intro ? { intro: book.intro } : {}),
      ...(book.latest_chapter_title ? { update: book.latest_chapter_title } : {}),
    });
  });
}

/** 指定频道的采集策略。 */
export const qimaoFictionBoard = (key: QimaoChannelKey): (() => Promise<ReadonlyArray<HotboardItem>>) =>
  () => fetchQimao(QIMAO_CHANNELS[key].path, QIMAO_CHANNELS[key].name);
