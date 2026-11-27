/**
 * DeAiReport — 天工AI检测报告渲染（检测面板与检测记录详情共用）。
 *
 * 从 DeAiPanel 拆出来：检测结果在两个地方展示——刚检测完的面板、记录列表点开的
 * 回放。两处必须是同一份渲染，否则「记录里看到的」和「当时看到的」会漂移。
 * 报告下载（buildReportHtml）的数据同源：页面展示什么，报告就是什么。
 *
 * 不含改写：改写是独立功能，报告只反映检测结果。
 */

import {
  CheckCircle2, Gauge, ScanSearch, Ruler, ShieldAlert, ShieldCheck, ShieldQuestion,
} from "lucide-react";
import type { DeAiVerdictResponse, DeAiBand, DeAiSignal } from "../lib/api";

const BAND_ICON: Record<DeAiBand, typeof ShieldCheck> = {
  human: ShieldCheck,
  suspect: ShieldQuestion,
  ai: ShieldAlert,
};

const SIGNAL_ICON: Record<DeAiSignal["id"], typeof Gauge> = {
  perplexity: Gauge,
  judge: ScanSearch,
  surface: Ruler,
};

const SIGNAL_STATUS_TEXT: Record<DeAiSignal["status"], string> = {
  ok: "",
  uncalibrated: "未标定",
  skipped: "未启用",
  failed: "失败",
};

const BAND_TEXT: Record<DeAiBand, string> = {
  human: "人工特征",
  suspect: "疑似 AI",
  ai: "AI 特征",
};

/** 风险分 → 百分比（1–99 夹逼：单一信号没资格说 0% 或 100%）。 */
export function fmtAiPct(v: number | null): string {
  if (v === null) return "—";
  return `${Math.min(99, Math.max(1, Math.round(v * 100)))}%`;
}

export function DeAiReport({ result, compact = false, chapter = false, onLocate, locatableIds }: {
  readonly result: DeAiVerdictResponse;
  /** compact：嵌入统一报告卡（DeAiVerdictChart 已承载主数值与占比），省去自带 hero 与占比条。 */
  readonly compact?: boolean;
  readonly chapter?: boolean;
  readonly onLocate?: (id: string) => void;
  readonly locatableIds?: ReadonlySet<string>;
}) {
  const verdict = result.verdict;
  const detection = result.detection;
  const judge = result.judge;
  const band = verdict.band;
  const legacy = result.reportVersion !== "full-text-v3";

  const aiPct = verdict.aigcValue !== null ? Math.min(99, Math.max(1, Math.round(verdict.aigcValue * 100))) : null;
  const humanPct = aiPct !== null ? 100 - aiPct : null;

  const aiEvidence = judge?.evidence.filter((e) => e.direction === "ai") ?? [];
  const humanEvidence = judge?.evidence.filter((e) => e.direction === "human") ?? [];

  const BandIcon = band ? BAND_ICON[band] : ShieldQuestion;

  const locate = (id: string) => onLocate && locatableIds?.has(id) ? <button type="button" className="deai-locate" onClick={() => onLocate(id)}>定位正文</button> : null;
  const coverage = (
    <div className="deai-sec" aria-label="全文统计分析覆盖">
        <div className="deai-sec-t">全文统计分析覆盖 · {result.coverage?.status === "complete" ? "全文已分析" : result.coverage?.status === "partial" ? "部分完成" : "覆盖未验证"}</div>
        {result.coverage ? <p>
          已验证 {result.coverage.analyzedChars}/{result.coverage.totalChars} 字（{(result.coverage.ratio * 100).toFixed(1)}%）
          · 已验证段计分 {result.coverage.scoredTokens}/{result.coverage.expectedScoredTokens} 个目标 token
          {result.coverage.status !== "complete" && "；失败或未验证段不计入完整覆盖。"}
        </p> : <p>此记录未保存全文覆盖证据，不能确认是否截断。</p>}
        <p>完整分析表示文本已计分，不表示生成来源已确认。风险分是实验结果，不是 AI 字数占比。</p>
      </div>
  );
  const signals = (
    <div className="deai-signals">
        {verdict.signals.map((s) => {
          const Icon = SIGNAL_ICON[s.id];
          const eff = s.effectiveWeight;
          return (
            <div key={s.id} className={`deai-signal is-${s.status}`} title={s.note ?? undefined}>
              <span className="deai-signal-h"><Icon size={13} /> {s.label}</span>
              <span className="deai-signal-v">
                {s.status === "ok" && s.value !== null ? `${Math.round(s.value * 100)}%` : SIGNAL_STATUS_TEXT[s.status]}
              </span>
              <span className="deai-signal-w">
                权重 {Math.round(s.weight * 100)}/100
                {eff !== undefined && Math.abs(eff - s.weight) > 0.005 && ` · 本次实际 ${Math.round(eff * 100)}/100`}
              </span>
              {s.note && <span className="deai-signal-note">{s.note}</span>}
            </div>
          );
        })}
      </div>
  );
  const segments = (
    result.segments && result.segments.length > 0 && <div className="deai-sec">
        <div className="deai-sec-t">全文分段 · {result.segments.length} 段</div>
        {result.segments.map(segment => {
          const segProb = segment.verdictProbability ?? segment.aiProbability;
          const segBand = segment.verdictBand ?? segment.band;
          const segLegacy = segment.verdictProbability === undefined && segment.verdictBand === undefined;
          const source = segment.bandSource === "judge" ? "（审校师）" : segment.bandSource === "perplexity" ? "（困惑度）" : "";
          return <details key={segment.index} className="deai-evidence">
            <summary>第 {segment.index + 1} 段 · 第 {segment.start + 1}–{segment.end} 字 · {segProb !== null && segBand
              ? `AI 风险 ${fmtAiPct(segProb)} · ${BAND_TEXT[segBand]}${source}`
              : segLegacy
                ? segment.aiProbability === null ? "分类未知" : `分段风险 ${segment.aiProbability.toFixed(2)}`
                : segment.status === "failed" ? "本段未取得结论" : "未取得分段结论"}</summary>
          {segment.note && <p>{segment.note}</p>}
          {segment.coverage && <p>{segment.coverage.scoredTokens}/{segment.coverage.expectedScoredTokens} 个目标 token · {segment.coverage.modelId} · {segment.coverage.featureVersion}</p>}
          {segment.features && <p>困惑度 {segment.features.perplexity?.toFixed(2)} · logprob 波动 {segment.features.logprobStd?.toFixed(2)}（统计特征，不是 AI 概率）</p>}
          <p style={{ whiteSpace: "pre-wrap" }}>{segment.text}</p>
        </details>;
        })}
      </div>
  );
  const stylometry = (
    detection.stylometry?.measurable && detection.stylometry.metrics.length > 0 && (
        <div className="deai-sec">
          <div className="deai-sec-t">
            文体指标 · 对照人类小说区间
            {detection.stylometry.outOfBand > 0 && <em> {detection.stylometry.outOfBand} 项偏离</em>}
          </div>
          {detection.stylometry.metrics.map((m) => (
            <div key={m.id} className={`deai-metric ${m.deviation ? `is-${m.deviation}` : ""}`}>
              <span className="deai-metric-label" title={m.meaning}>{m.label}</span>
              <span className="deai-metric-value">{m.value}</span>
              <span className="deai-metric-band">人类 {m.humanLow}–{m.humanHigh}</span>
              {m.deviation && (
                <span className="deai-metric-dev">
                  {m.deviation === "high" ? "偏高" : "偏低"} {Math.round(m.excess * 100)}%
                </span>
              )}
            </div>
          ))}
        </div>
      )
  );

  const suggestions = (<>
      {/* ── 规则命中 ── */}
      {detection.issues.length > 0 && (
        <div className="deai-sec">
          <div className="deai-sec-t">
            {chapter ? `问题与建议 · ${detection.issues.length} 项` : `检测发现 ${detection.summary.totalIssues} · 高危 ${detection.summary.highSeverity} · 中 ${detection.summary.mediumSeverity} · 低 ${detection.summary.lowSeverity}`}
          </div>
          {detection.issues.map((issue, i) => (
            <div key={`${issue.ruleId}-${i}`} className={`deai-issue is-${issue.severity}`}>
              <div className="deai-issue-h">
                <span>{issue.description}</span>
                <i className={`deai-sev is-${issue.severity}`}>{chapter ? { high: "优先修改", medium: "建议修改", low: "轻微提示" }[issue.severity] : issue.severity}</i>
              </div>
              {issue.matchedText && <div className="deai-issue-match">「{issue.matchedText}」</div>}
              {locate(`is-${i}`)}
              <div className="deai-issue-sug">建议:{issue.suggestion}</div>
            </div>
          ))}
        </div>
      )}

      {/* ── 整章文风提示：没有句子定位，所以不混进上面的逐句命中列表 ── */}
      {result.styleCheck?.status === "complete" && result.styleCheck.findings.length > 0 && (
        <div className="deai-sec">
          <div className="deai-sec-t">整章文风提示 {result.styleCheck.findings.length}</div>
          {result.styleCheck.findings.map((finding) => (
            <div key={finding.dimension} className="deai-issue is-medium">
              <div className="deai-issue-h"><span>{finding.description}</span></div>
              <div className="deai-issue-sug">建议:{finding.suggestion}</div>
            </div>
          ))}
          <div className="deai-issue-sug">整章判断，不定位到具体句子；未计入上方命中统计。</div>
        </div>
      )}

      {detection.vocabularyIssues.length > 0 && (
        <div className="deai-sec">
          <div className="deai-sec-t">词汇替换建议</div>
          {detection.vocabularyIssues.map((v, i) => (
            <div key={i} className="deai-vocab">
              <s>{v.from}</s><span>→</span><b>{v.to}</b>
              <i className="deai-vocab-n">×{v.count}</i>
              <i className={`deai-tier is-t${v.tier}`}>T{v.tier}</i>
            </div>
          ))}
        </div>
      )}

  </>);

  return (
    <div className="deai-result">
      {!chapter && coverage}
      {!compact && (
      <>
      <div className={`deai-aigc ${band ? `is-${band}` : "is-none"}`}>
        <div className="deai-aigc-num">
          <small>AI 风险</small>
          <strong>{verdict.aigcValue !== null ? fmtAiPct(verdict.aigcValue) : "—"}</strong>
        </div>
        <div className="deai-aigc-band">
          <span className="deai-aigc-chip"><BandIcon size={14} /> {verdict.bandLabel ?? "无法判定"}</span>
          <span className="deai-aigc-meaning">
            {legacy ? "旧版记录：未保存完整覆盖与独立标定依据，原档位不能作为生成来源证明。" : verdict.bandMeaning ?? "缺少经过独立标定的模型证据，暂不能判断生成来源。"}
          </span>
          <span className="deai-aigc-conf">
            {aiPct !== null ? `人工特征 ${humanPct}% · AI 风险 ${aiPct}%` : "模型侧信号缺席，无法给出结论"}
            {typeof detection.aiRisk === "number" && ` · 人味分 ${detection.score}/100`}
          </span>
        </div>
      </div>

      {/* 人工 / AI 占比条（朱雀式一眼看懂）：宽度就是融合风险分的两个侧面 */}
      {aiPct !== null && (
        <div className="deai-split" aria-hidden>
          <div className="deai-split-human" style={{ width: `${humanPct}%` }}><i>人工特征 {humanPct}%</i></div>
          <div className="deai-split-ai" style={{ width: `${aiPct}%` }}><i>{aiPct >= 12 ? `AI 风险 ${aiPct}%` : ""}</i></div>
        </div>
      )}
      </>
      )}

      {chapter && <div className="deai-sec deai-chapter-coverage" role="status">
        <p>{result.coverage?.status === "complete" ? "全文已分析" : result.coverage?.status === "partial" ? "部分完成" : "覆盖未验证"}
          {result.coverage && ` · 已验证 ${result.coverage.analyzedChars}/${result.coverage.totalChars} 字`}</p>
        <p>风险分是实验结果，不代表 AI 字数占比或生成来源证明。</p>
      </div>}
      {/* ── 评估维度（权重按满分 100 折算；有路缺席时同时给本次实际权重） ── */}
      {!chapter && signals}

      {verdict.warnings.length > 0 && (
        <div className="deai-caveat">
          {verdict.warnings.map((w, i) => <div key={i}>{w}</div>)}
        </div>
      )}

      {chapter && suggestions}

      {!chapter && segments}

      {/* ── 审校师证据 ── */}
      {judge && (
        <div className="deai-sec">
          <div className="deai-sec-t">
            AI 特征审校师{judge.model ? ` · ${judge.model}` : ""} · 本路送审 {judge.sampledChars} 字
            {judge.patternDensityPerK !== null && (
              <em className={judge.patternDensityPerK > 5 ? "is-bad" : "is-ok"}>
                {" "}AI 模式 {judge.patternDensityPerK}/千字{judge.patternDensityPerK > 5 ? "（门禁 ≤5）" : ""}
              </em>
            )}
          </div>
          {judge.summary && <p className="deai-judge-summary">{judge.summary}</p>}
          {aiEvidence.length > 0 && (
            <div className="deai-evidence-group">
              <div className="deai-evidence-label">AI 证据 {aiEvidence.length}</div>
              {aiEvidence.map((e, i) => (
                <div key={`ai-${i}`} className={`deai-evidence is-ai is-${e.severity}`}>
                  <span className="deai-evidence-pattern">{e.pattern}</span>
                  <i className="deai-evidence-cat">{e.category}</i>
                  {e.quote && <q>{e.quote}</q>}
                  {locate(`ev-${judge.evidence.indexOf(e)}`)}
                </div>
              ))}
            </div>
          )}
          {humanEvidence.length > 0 && (
            <div className="deai-evidence-group">
              <div className="deai-evidence-label">人味证据 {humanEvidence.length}</div>
              {humanEvidence.map((e, i) => (
                <div key={`hu-${i}`} className={`deai-evidence is-human`}>
                  <span className="deai-evidence-pattern">{e.pattern}</span>
                  <i className="deai-evidence-cat">{e.category}</i>
                  {e.quote && <q>{e.quote}</q>}
                  {locate(`ev-${judge.evidence.indexOf(e)}`)}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── 文体指标 ── */}
      {!chapter && stylometry}

      {!chapter && suggestions}

      {chapter && <details className="deai-chapter-details">
        <summary>检测依据与详细指标</summary>
        {coverage}{signals}{segments}{stylometry}
      </details>}

      {/* 有整章文风提示时不能报「未发现问题」——提示也是发现，只是没有句子定位。 */}
      {!judge && detection.issues.length === 0 && detection.vocabularyIssues.length === 0
        && !(result.styleCheck?.status === "complete" && result.styleCheck.findings.length > 0) && (
        <div className="deai-verdict is-pass">
          <CheckCircle2 size={14} /> 本地规则与文体指标未发现问题
        </div>
      )}
    </div>
  );
}
