/**
 * DeAiZhuqueReport —— 朱雀检测报告（腾讯网关结果，独立刻度）。
 *
 * 主数值是 ratio_confidence（AI + 疑似内容占比），拆解成人工/AI/疑似三段
 * 占比条——这是朱雀自己的口径，与天工融合分互不折算；softmax_confidence
 * 是模型整体置信度，作辅助信息。逐段判定列表与左栏原文标注双向联动
 * （点列表项 → 左栏对应段滚动定位 + 闪烁）。
 *
 * 不含改写：朱雀模式只做检测；改写优化的是我们自己的规则体系，放在天工页签。
 */

import { ShieldAlert, ShieldQuestion, ShieldCheck } from "lucide-react";
import type { ZhuqueVerdictResponse } from "../lib/api";
import { focusDeAiAnnotation } from "./DeAiAnnotatedText";

const TONE_TEXT = { human: "人工", suspect: "疑似 AI", ai: "AI" } as const;
const TONE_ICON = { human: ShieldCheck, suspect: ShieldQuestion, ai: ShieldAlert } as const;

/** 占比 → 档位（与天工三档刻度同阈值：<0.5 人工 / <0.99 疑似 / ≥0.99 AI）。 */
function bandOfRatio(ratio: number): "human" | "suspect" | "ai" {
  if (ratio >= 0.99) return "ai";
  if (ratio >= 0.5) return "suspect";
  return "human";
}

const BAND_TEXT = { human: "人工特征", suspect: "疑似 AI", ai: "AI 特征" } as const;
const BAND_MEANING = {
  human: "疑似风险内容占比低；检测针对文本表面，不能据此证明由人类创作。",
  suspect: "出现 AI 风格内容，建议结合分段判定逐段复核。",
  ai: "疑似风险内容占比很高；这是第三方检测结论，不能据此确定生成来源。",
} as const;

export function DeAiZhuqueReport({ result, compact = false }: {
  readonly result: ZhuqueVerdictResponse;
  /** compact：嵌入统一报告卡（DeAiVerdictChart 已承载主数值与占比条），省去自带 hero 与占比条。 */
  readonly compact?: boolean;
}) {
  const pct = Math.min(99, Math.max(1, Math.round(result.ratioConfidence * 100)));
  const band = bandOfRatio(result.ratioConfidence);
  const BandIcon = TONE_ICON[band];
  const { human, ai, suspect } = result.labelsRatio;
  const humanPct = Math.round(human * 100);
  const aiPct = Math.round(ai * 100);
  const suspectPct = Math.round(suspect * 100);
  const tokens = result.usage.makersTokens ?? result.usage.totalTokens;
  /** 置信度展示口径：单一信号没资格说 0% 或 100%。 */
  const fmtConf = (v: number) => `${Math.min(99, Math.max(1, Math.round(v * 100)))}%`;

  return (
    <div className="deai-result deai-zq">
      {!compact && (
      <>
      <div className={`deai-aigc is-${band}`}>
        <div className="deai-aigc-num">
          <small>疑似风险占比</small>
          <strong>{pct}%</strong>
        </div>
        <div className="deai-aigc-band">
          <span className="deai-aigc-chip"><BandIcon size={14} /> {BAND_TEXT[band]}</span>
          <span className="deai-aigc-meaning">{BAND_MEANING[band]}</span>
          <span className="deai-aigc-conf">
            腾讯朱雀判定 · 模型置信度 {fmtConf(result.softmaxConfidence)}
            {tokens !== null && ` · 本次消耗 ${tokens.toLocaleString()} token`}
          </span>
        </div>
      </div>

      {/* 人工 / AI / 疑似 三段占比条（朱雀口径，与页面占比条同一视觉语言） */}
      <div className="deai-zq-split" aria-hidden>
        <div className="deai-zq-split-human" style={{ width: `${humanPct}%` }}><i>{humanPct >= 12 ? `人工 ${humanPct}%` : ""}</i></div>
        <div className="deai-zq-split-ai" style={{ width: `${aiPct}%` }}><i>{aiPct >= 12 ? `AI ${aiPct}%` : ""}</i></div>
        <div className="deai-zq-split-suspect" style={{ width: `${suspectPct}%` }}><i>{suspectPct >= 12 ? `疑似 ${suspectPct}%` : ""}</i></div>
      </div>
      </>
      )}

      <div className="deai-sec">
        <div className="deai-sec-t">全文分段 · {result.segments.length} 段（点击定位到原文）</div>
        <div className="deai-zq-segments">
          {result.segments.map((segment) => (
            <button
              key={segment.index}
              type="button"
              className={`deai-zq-seg is-${segment.tone}`}
              onClick={() => focusDeAiAnnotation(`zq-${segment.index}`)}
            >
              <span className="deai-zq-seg-band">{TONE_TEXT[segment.tone]}</span>
              <span className="deai-zq-seg-conf">{fmtConf(segment.conf)}</span>
              <span className="deai-zq-seg-pos">第 {segment.start + 1}–{segment.end} 字</span>
              <span className="deai-zq-seg-text">{segment.text.replace(/\s+/gu, " ").slice(0, 42)}{segment.text.length > 42 ? "…" : ""}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="deai-caveat">
        <div>朱雀是独立第三方检测，与天工融合分是两套刻度，不互相折算、不参与本系统改写建议。</div>
        <div>检测针对文本表面特征；无论分数高低，都不能单独证明或否定「由人类创作」。</div>
      </div>

      {/* 朱雀模式不提供改写：改写优化的是天工自己的规则体系，按钮下拉里切回天工即可 */}
      <p className="deai-zq-hint">想要修改建议？在「开始检测」按钮上把引擎切回天工融合。</p>
    </div>
  );
}