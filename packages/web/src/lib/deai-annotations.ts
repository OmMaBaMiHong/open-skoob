/**
 * 原文标注数据层 —— 把检测结论换成「原文上的高亮区间 + 备注卡」。
 *
 * 页面（DeAiAnnotatedText）与下载 HTML 报告（buildZhuqueReportHtml）共用同
 * 一份布局结果：页面展示什么标注，报告里就是什么标注。
 *
 * 区间口径：检测里的 position 是字符偏移（UTF-16 码元，与 slice 对齐）。
 * 两个来源：
 *   - 朱雀：逐段标注（start/end 后端已换算并截断），天然不重叠；
 *   - 天工：规则命中（精确 position）优先，审校师证据按引文在空闲区间定位，
 *     找不到原文的引文只进右栏列表、不上原文。
 */

import type { DeAiVerdictResponse, ZhuqueVerdictResponse } from "./api";

export type DeAiAnnotationTone = "human" | "suspect" | "ai" | "muted";

export interface DeAiAnnotation {
  readonly id: string;
  readonly start: number;
  readonly end: number;
  readonly tone: DeAiAnnotationTone;
  /** 备注卡标题（一句话结论）。 */
  readonly title: string;
  /** 备注卡正文（证据说明 / 修改建议）。 */
  readonly note?: string;
}

export interface DeAiAnnotationPiece {
  readonly text: string;
  readonly annotation: DeAiAnnotation | null;
}

export const ANNOTATION_TONE_LABEL: Record<DeAiAnnotationTone, string> = {
  human: "人工特征",
  suspect: "疑似 AI",
  ai: "AI 特征",
  muted: "提示",
};

/** 百分比展示口径与 fmtAiPct 一致：单一信号没资格说 0% 或 100%。 */
function fmtConf(conf: number): string {
  return `${Math.min(99, Math.max(1, Math.round(conf * 100)))}%`;
}

/** 朱雀逐段标注：tone 直接来自网关档位，标题带置信度。 */
export function buildZhuqueAnnotations(payload: ZhuqueVerdictResponse): ReadonlyArray<DeAiAnnotation> {
  return payload.segments
    .filter((s) => s.end > s.start)
    .map((s) => ({
      id: `zq-${s.index}`,
      start: s.start,
      end: s.end,
      tone: s.tone,
      title: `${ANNOTATION_TONE_LABEL[s.tone]} · 置信度 ${fmtConf(s.conf)}`,
      note: `朱雀判定第 ${s.order} 段为「${ANNOTATION_TONE_LABEL[s.tone]}」。分段判定是模型对每一段的独立打分，不改变整篇占比结论。`,
    }));
}

/** 天工标注：规则命中（精确位置）+ 审校师证据（按引文定位，找不到就跳过）。 */
export function buildTianAnnotations(
  result: DeAiVerdictResponse,
  content: string,
): ReadonlyArray<DeAiAnnotation> {
  const annotations: DeAiAnnotation[] = [];

  result.detection.issues.forEach((issue, index) => {
    const { start, end } = issue.position;
    if (end <= start) return;
    annotations.push({
      id: `is-${index}`,
      start,
      end,
      tone: issue.severity === "high" ? "ai" : issue.severity === "medium" ? "suspect" : "muted",
      title: issue.name,
      note: `${issue.description}${issue.suggestion ? ` 建议：${issue.suggestion}` : ""}`,
    });
  });

  const evidence = result.judge?.evidence ?? [];
  evidence.forEach((item, index) => {
    if (!item.quote) return;
    const start = content.indexOf(item.quote);
    if (start < 0 || content.indexOf(item.quote, start + 1) >= 0) return; // 引文不存在或出现多次时不猜位置。
    annotations.push({
      id: `ev-${index}`,
      start,
      end: start + item.quote.length,
      tone: item.direction === "ai" ? "ai" : "human",
      title: item.pattern,
      note: `${item.category} · ${item.direction === "ai" ? "AI 证据" : "人味证据（反向）"} · 严重度 ${item.severity}`,
    });
  });

  return annotations;
}

/**
 * 把标注铺进正文：按起点排序（同起点长者优先），贪心丢弃与已收区间重叠的
 * 标注——重叠时宁可少标一条，也不能让两个颜色叠在同一段字上。
 */
export function layoutAnnotations(
  content: string,
  annotations: ReadonlyArray<DeAiAnnotation>,
): ReadonlyArray<DeAiAnnotationPiece> {
  const sorted = [...annotations]
    .filter((a) => a.start >= 0 && a.end <= content.length && a.end > a.start)
    .sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const kept: DeAiAnnotation[] = [];
  let lastEnd = 0;
  for (const annotation of sorted) {
    if (annotation.start >= lastEnd) {
      kept.push(annotation);
      lastEnd = annotation.end;
    }
  }

  const pieces: DeAiAnnotationPiece[] = [];
  let cursor = 0;
  for (const annotation of kept) {
    if (annotation.start > cursor) pieces.push({ text: content.slice(cursor, annotation.start), annotation: null });
    pieces.push({ text: content.slice(annotation.start, annotation.end), annotation });
    cursor = annotation.end;
  }
  if (cursor < content.length) pieces.push({ text: content.slice(cursor), annotation: null });
  return pieces;
}
