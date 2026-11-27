/**
 * 网文榜采集 · 统一父类模板（用户裁决 2026-09-10：模板 + 策略）。
 *
 * 各平台策略文件（fanqie/qidian/qimao/jjwxc/short）只负责「怎么抓、怎么解析」，
 * 条目形状、指标文案、简介截断等规范化一律走这里——与 Openwrite/上游
 * story-long-scan 的采集字段规范对齐：
 *   排名（由数组顺序隐含）/ 书名 / 作者 / 题材 / 状态 / 字数 / 核心指标 / 标签 / 简介(截断100字)。
 * 质量门沿用其硬规则：有效条目 < SPARSE_THRESHOLD 标「数据稀疏」（读侧按条数判定）。
 */
import type { HotboardItem } from "../../types.js";

/** 有效样本下限：低于该值的方向不允许在扫榜结论里给高可行性。 */
export const SPARSE_THRESHOLD = 15;

/** 平台核心指标文案（进 meta.metricLabel，展示/分析共用）。 */
export interface NovelItemInput {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly author?: string;
  /** 原平台提供的书籍封面，不生成替代图。 */
  readonly coverUrl?: string;
  /** 题材/分类（平台口径）。 */
  readonly category?: string;
  /** 标签热词（如番茄简介开头【】内）。 */
  readonly tags?: string;
  /** 状态文案（连载/完结/签约…）。 */
  readonly status?: string;
  /** 字数（平台口径文案，如「905.96万字」）。 */
  readonly wordCount?: string;
  /** 数值化热度（跨板排序用，口径不跨平台比较）。 */
  readonly heat?: number;
  /** 平台核心指标原文（如「132.6万热度」「2.1万收藏」）。 */
  readonly metricLabel?: string;
  /** 简介（超 100 字自动截断）。 */
  readonly intro?: string;
  /** 最新更新（章节/时间）。 */
  readonly update?: string;
  /** 原平台评分与实际评分人数；未知人数不填，不由在读人数代替。 */
  readonly rating?: number;
  readonly ratingCount?: number;
}

/** 简介 >100 字在最近的句读处截断加 …（Openwrite 清洗规则）。 */
export function truncateIntro(text: string, max = 100): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  if (clean.length <= max) return clean;
  const window = clean.slice(0, max);
  const cut = Math.max(window.lastIndexOf("。"), window.lastIndexOf("！"), window.lastIndexOf("？"), window.lastIndexOf("；"));
  return (cut > max / 2 ? window.slice(0, cut + 1) : window) + "…";
}

export function novelItem(input: NovelItemInput): HotboardItem {
  return {
    id: input.id,
    title: input.title,
    url: input.url,
    ...(input.heat !== undefined ? { heat: input.heat } : {}),
    ...(input.metricLabel ? { heatLabel: input.metricLabel } : {}),
    ...(input.intro ? { summary: truncateIntro(input.intro) } : {}),
    meta: {
      ...(input.coverUrl && /^https?:\/\//i.test(input.coverUrl) ? { coverUrl: input.coverUrl } : {}),
      ...(input.author ? { author: input.author } : {}),
      ...(input.category ? { category: input.category } : {}),
      ...(input.tags ? { tags: input.tags } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.wordCount ? { wordCount: input.wordCount } : {}),
      ...(input.metricLabel ? { metricLabel: input.metricLabel } : {}),
      ...(input.update ? { update: input.update } : {}),
      ...(typeof input.rating === "number" && Number.isFinite(input.rating) ? { rating: input.rating } : {}),
      ...(typeof input.ratingCount === "number" && Number.isInteger(input.ratingCount) && input.ratingCount > 0 ? { ratingCount: input.ratingCount } : {}),
    },
  };
}

/** 数据稀疏判定：读侧（扫榜/前端）据此标注。 */
export function isSparseBoard(itemCount: number): boolean {
  return itemCount < SPARSE_THRESHOLD;
}

/** 晋江等 gb18030 页面：取原始字节自行解码（fetchHotboardText 会按 UTF-8 解出乱码）。 */
export async function fetchHotboardBuffer(url: string, headers?: Readonly<Record<string, string>>): Promise<ArrayBuffer> {
  const response = await fetch(url, {
    headers: {
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
      "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      ...headers,
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`);
  return await response.arrayBuffer();
}
