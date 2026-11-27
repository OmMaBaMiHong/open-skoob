/**
 * DeAiVerdictChart — 报告卡右上部的「预置结论区」：横幅 + 环形占比图 + 图例。
 *
 * 设计对标腾讯朱雀检测页（matrix.tencent.com/ai-detect）：报告结构常驻——
 * 没检测时环形图就是 0（灰环、中心 —），检测完按引擎填入两三种占比。
 * 天工与朱雀共用同一张图、同一套图例（人工绿 / 疑似琥珀 / AI 红），
 * 只是 sourceLine 与数值口径不同：
 *   - 天工：融合风险分（aigcValue），占比来自分段结论 ratios（缺省时按 aigcValue 拆两段）；
 *   - 朱雀：疑似风险占比（ratioConfidence），占比来自 labelsRatio。
 */

import { ShieldAlert, ShieldQuestion, ShieldCheck } from "lucide-react";
import { isZhuqueResult, type DeAiBand, type DeAiVerdictResponse, type ZhuqueVerdictResponse } from "../lib/api";

export interface DeAiVerdictSummary {
  /** 主数值 0–1（AI 风险 / 疑似风险占比）；未检测为 null。 */
  readonly value: number | null;
  readonly band: DeAiBand | null;
  readonly bandLabel: string;
  readonly meaning: string;
  /** 判定来源一行字（引擎、置信度、人味分等）。 */
  readonly sourceLine: string;
  readonly ratios: { readonly human: number; readonly suspect: number; readonly ai: number } | null;
}

const BAND_TEXT: Record<DeAiBand, string> = { human: "人工特征", suspect: "疑似 AI", ai: "AI 特征" };
const BAND_ICON = { human: ShieldCheck, suspect: ShieldQuestion, ai: ShieldAlert } as const;

/** 单一信号没资格说 0% 或 100%。 */
function fmtPct(v: number): string {
  return `${Math.min(99, Math.max(1, Math.round(v * 100)))}%`;
}

const R = 15.9155; // 周长恰好 100，dasharray 直接用百分比。

/** 从任一引擎的结果里提取结论区的展示数据（主数值/档位/占比/来源一行字）。 */
export function buildVerdictSummary(result: DeAiVerdictResponse | ZhuqueVerdictResponse): DeAiVerdictSummary {
  if (isZhuqueResult(result)) {
    const tokens = result.usage.makersTokens ?? result.usage.totalTokens;
    const band = result.ratioConfidence >= 0.99 ? "ai" : result.ratioConfidence >= 0.5 ? "suspect" : "human";
    return {
      value: result.ratioConfidence,
      band,
      bandLabel: BAND_TEXT[band],
      meaning: "疑似风险占比 = AI + 疑似 AI 内容占比（朱雀口径），建议结合分段判定逐段复核。",
      sourceLine: `腾讯朱雀判定 · 模型置信度 ${Math.min(99, Math.max(1, Math.round(result.softmaxConfidence * 100)))}%${tokens !== null ? ` · 本次消耗 ${tokens.toLocaleString()} token` : ""}`,
      ratios: { human: result.labelsRatio.human, suspect: result.labelsRatio.suspect, ai: result.labelsRatio.ai },
    };
  }
  const { verdict, detection } = result;
  const ratios = result.ratios
    ? { human: result.ratios.human, suspect: result.ratios.suspect, ai: result.ratios.ai }
    : verdict.aigcValue !== null ? { human: 1 - verdict.aigcValue, suspect: 0, ai: verdict.aigcValue } : null;
  return {
    value: verdict.aigcValue,
    band: verdict.band,
    bandLabel: verdict.bandLabel ?? "无法判定",
    meaning: verdict.bandMeaning ?? "缺少经过独立标定的模型证据，暂不能判断生成来源。",
    sourceLine: `天工三路融合判定${typeof detection.score === "number" ? ` · 人味分 ${detection.score}/100` : ""}`,
    ratios,
  };
}

export function DeAiVerdictChart({ summary }: { readonly summary: DeAiVerdictSummary | null }) {
  const idle = summary === null || summary.value === null;
  const value = idle ? null : summary.value;
  const ratios = !idle && summary.ratios
    ? summary.ratios
    : value !== null
      ? { human: 1 - value, suspect: 0, ai: value }
      : { human: 0, suspect: 0, ai: 0 };
  const parts = [
    { key: "human", label: "人工特征", pct: Math.round(ratios.human * 100), cls: "var(--ok)" },
    { key: "suspect", label: "疑似 AI", pct: Math.round(ratios.suspect * 100), cls: "var(--warn)" },
    { key: "ai", label: "AI 特征", pct: Math.round(ratios.ai * 100), cls: "var(--danger)" },
  ] as const;

  // 三个圆环段落：依次累计 dashoffset，避免浮点缝隙。
  let acc = 25;
  const BandIcon = !idle && summary.band ? BAND_ICON[summary.band] : ShieldQuestion;

  return (
    <div className="deai-vchart">
      <div className={`deai-vbanner ${idle ? "is-idle" : summary.band ? `is-${summary.band}` : ""}`}>
        <span className="deai-vbanner-chip">
          <BandIcon size={14} /> {idle ? "未检测" : summary.bandLabel}
        </span>
        <p>{idle ? "粘贴正文或选一个示例，点击「开始检测」。" : summary.meaning}</p>
        {!idle && <span className="deai-vbanner-src">{summary.sourceLine}</span>}
      </div>

      <div className="deai-vchart-body">
        <svg className="deai-donut" viewBox="0 0 42 42" role="img" aria-label="AI 风险占比环形图">
          {/* 旋转只作用于圆环段；中心文字不转。 */}
          <g transform="rotate(-90 21 21)">
            <circle className="deai-donut-track" cx="21" cy="21" r={R} fill="none" strokeWidth="5" />
            {parts.map((part) => {
              const dash = Math.max(0, Math.min(100, part.pct));
              const circle = (
                <circle
                  key={part.key}
                  cx="21" cy="21" r={R} fill="none" strokeWidth="5"
                  stroke={part.cls}
                  strokeDasharray={`${dash} ${100 - dash}`}
                  strokeDashoffset={acc}
                  strokeLinecap="butt"
                />
              );
              acc -= dash;
              return circle;
            })}
          </g>
          <text className="deai-donut-num" x="21" y="20.5" textAnchor="middle" fontSize="8.5" fontWeight="700">
            {value !== null ? fmtPct(value) : "—"}
          </text>
          <text className="deai-donut-sub" x="21" y="26.5" textAnchor="middle" fontSize="3.6">AI 风险</text>
        </svg>
        <div className="deai-legend">
          {parts.map((part) => (
            <div key={part.key} className="deai-legend-row">
              <i style={{ background: part.cls }} />
              <span>{part.label}</span>
              <b>{idle ? "—" : `${part.pct}%`}</b>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
