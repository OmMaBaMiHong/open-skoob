/**
 * 天工AI检测报告 HTML 生成（记录详情 → 可下载的单文件 .html）。
 *
 * 原则（用户裁决 2026-09-09）：**页面展示什么，报告就是什么**——章节结构、
 * 文案、数字与 DeAiReport / DeAiZhuqueReport 完全同源（同一份 result JSON），
 * 只换皮成带内联样式的独立 HTML：双击即可打开，浏览器 Ctrl+P 可直接存成 PDF。
 * 两种引擎按 record.engine 分发（天工融合 / 朱雀），同一份基础样式。
 *
 * 不含改写：报告只反映检测结果（改写是独立功能）。
 */

import type { DeAiRecordDetail, DeAiSegment, DeAiVerdictResponse, ZhuqueVerdictResponse } from "./api";
import { isZhuqueResult } from "./api";
import { buildZhuqueAnnotations, layoutAnnotations } from "./deai-annotations";
import type { DeAiSignal } from "./api";
import { cssToken } from "./css-token";

/** band → 展示色令牌（与页面同语义：人工绿 / 疑似琥珀 / AI 红）。
 * 报告虽是独立导出的单文件 HTML（吃不到站内 CSS 变量继承），颜色唯一事实源
 * 仍是 tokens.css：生成报告时经 cssToken() 读令牌真值，内联进导出的 HTML。 */
const BAND_COLOR_TOKEN: Record<string, string> = {
  human: "--ok",
  suspect: "--warn",
  ai: "--danger",
};

function bandColorOf(band: string): string {
  return cssToken(BAND_COLOR_TOKEN[band] ?? "--report-ink-soft");
}

const BAND_LABEL: Record<string, string> = {
  human: "人工特征",
  suspect: "疑似 AI",
  ai: "AI 特征",
};

const SIGNAL_STATUS_TEXT: Record<DeAiSignal["status"], string> = {
  ok: "",
  uncalibrated: "未标定",
  skipped: "未启用",
  failed: "失败",
};

function esc(s: string): string {
  return s
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

/** 风险分 → 百分比（1–99 夹逼：单一信号没资格说 0% 或 100%），与页面 DeAiReport 同口径。 */
function fmtAiPct(v: number | null): string {
  if (v === null) return "—";
  return `${Math.min(99, Math.max(1, Math.round(v * 100)))}%`;
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 两份报告（天工/朱雀）共用的基础样式。hero 的档位色由各自报告按 band 覆盖。
 * 颜色经 cssToken() 从 tokens.css 读取（石头灰系用 --report-* 作用域令牌，
 * 该令牌为固定浅色单作用域，与报告的固定浅色版式对应），生成时内联进 HTML。 */
function reportCss(): string {
  return `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font: 15px/1.7 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
         color: ${cssToken("--report-ink")}; background: white; max-width: 780px; margin: 0 auto; padding: 32px 20px 48px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .meta { color: ${cssToken("--report-muted")}; font-size: 13px; margin-bottom: 20px; }
  .hero { border: 1px solid ${cssToken("--report-line")}; border-left: 4px solid transparent; border-radius: 10px;
          padding: 18px 20px; margin-bottom: 16px; display: flex; gap: 24px; align-items: center; }
  .hero .num { font-size: 40px; font-weight: 700; white-space: nowrap; }
  .hero .num small { display: block; font-size: 12px; font-weight: 400; color: ${cssToken("--report-muted")}; }
  .hero .band { font-size: 15px; }
  .hero .conf { color: ${cssToken("--report-muted")}; font-size: 13px; margin-top: 4px; }
  .split { display: flex; height: 30px; border-radius: 8px; overflow: hidden; margin: 0 0 16px; font-size: 12.5px; }
  .split div { display: flex; align-items: center; justify-content: center; min-width: 0; overflow: hidden; white-space: nowrap; color: white; font-weight: 600; }
  h2 { font-size: 15px; margin: 26px 0 8px; padding-bottom: 6px; border-bottom: 1px solid ${cssToken("--report-line")}; }
  .muted { color: ${cssToken("--report-muted")}; font-size: 13px; }
  .original { white-space: pre-wrap; font-family: "Songti SC", "SimSun", serif;
              background: ${cssToken("--report-soft")}; border: 1px solid ${cssToken("--report-line")}; border-radius: 8px; padding: 16px 18px; }
  .foot { margin-top: 32px; padding-top: 12px; border-top: 1px solid ${cssToken("--report-line")};
          color: ${cssToken("--report-faint")}; font-size: 12px; display: flex; justify-content: space-between; }
  @media print { .original { max-height: none; overflow: visible; } body { padding: 0; } }
`;
}

/* 天工报告专有样式：评估维度表格、规则命中、审校师证据、通过态。 */
function tianCss(): string {
  return `
  table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
  th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid ${cssToken("--report-line-soft")}; vertical-align: top; }
  th { color: ${cssToken("--report-muted")}; font-weight: 500; white-space: nowrap; }
  .issue { padding: 8px 0; border-bottom: 1px dashed ${cssToken("--report-line-soft")}; }
  .sev { font-size: 12px; color: ${cssToken("--danger")}; border: 1px solid currentColor; border-radius: 4px; padding: 0 5px; }
  .ev-group { margin: 8px 0; }
  .ev-label { font-size: 13px; color: ${cssToken("--report-muted")}; margin: 10px 0 4px; }
  .ev { padding: 6px 0; border-bottom: 1px dashed ${cssToken("--report-line-soft")}; font-size: 14px; }
  .ev i { font-style: normal; color: ${cssToken("--warn")}; font-size: 12px; border: 1px solid ${cssToken("--report-warn-line")}; border-radius: 4px; padding: 0 5px; }
  .ev q { display: block; color: ${cssToken("--report-ink-soft")}; font-style: italic; }
  .pass { color: ${cssToken("--ok")}; background: ${cssToken("--report-ok-soft")}; border: 1px solid ${cssToken("--report-ok-line")}; border-radius: 8px; padding: 10px 14px; }
`;
}

/** 记录详情 → 自包含 HTML 报告字符串（无外部依赖，双击可开，可打印成 PDF）。 */
export function buildDeaiReportHtml(
  record: DeAiRecordDetail,
  result: DeAiVerdictResponse,
): string {
  const verdict = result.verdict;
  const detection = result.detection;
  const judge = result.judge;
  const band = verdict.band ?? "";
  const bandColor = bandColorOf(band);

  const aiEvidence = judge?.evidence.filter((e) => e.direction === "ai") ?? [];
  const humanEvidence = judge?.evidence.filter((e) => e.direction === "human") ?? [];

  const aiPct = verdict.aigcValue !== null ? Math.min(99, Math.max(1, Math.round(verdict.aigcValue * 100))) : null;
  const humanPct = aiPct !== null ? 100 - aiPct : null;
  const legacy = result.reportVersion !== "full-text-v3";

  /** 分段标题与页面 DeAiReport 同口径：AI 风险 x% · 档位（来源）。 */
  const segmentHead = (segment: DeAiSegment): string => {
    const segProb = segment.verdictProbability ?? segment.aiProbability;
    const segBand = segment.verdictBand ?? segment.band;
    const segLegacy = segment.verdictProbability === undefined && segment.verdictBand === undefined;
    const state = segProb !== null && segBand
      ? `AI 风险 ${fmtAiPct(segProb)} · ${BAND_LABEL[segBand]}${segment.bandSource === "judge" ? "（审校师）" : segment.bandSource === "perplexity" ? "（困惑度）" : ""}`
      : segLegacy
        ? (segment.aiProbability === null ? "分类未知" : `分段风险 ${segment.aiProbability.toFixed(2)}`)
        : segment.status === "failed" ? "本段未取得结论" : "未取得分段结论";
    return `第 ${segment.index + 1} 段 · 第 ${segment.start + 1}–${segment.end} 字 · ${state}`;
  };

  const coverageHtml = `<section><h2>全文统计分析覆盖</h2><p>${result.coverage
    ? `已验证 ${result.coverage.analyzedChars}/${result.coverage.totalChars} 字（${(result.coverage.ratio * 100).toFixed(1)}%）；已验证段计分 ${result.coverage.scoredTokens}/${result.coverage.expectedScoredTokens} 个目标 token`
    : "旧记录未保存全文覆盖证据，不能确认是否截断。"}</p><p>实验风险分不是 AI 生成概率或 AI 字数占比；完整计分不表示生成来源已确认。</p>
    ${(result.segments ?? []).map(segment => `<div><h3>${esc(segmentHead(segment))}</h3><p>${esc(segment.note ?? "")}</p>${segment.features ? `<p>困惑度 ${segment.features.perplexity?.toFixed(2)} · logprob 波动 ${segment.features.logprobStd?.toFixed(2)}（统计特征，不是 AI 概率）</p>` : ""}<p style="white-space:pre-wrap">${esc(segment.text)}</p></div>`).join("")}</section>`;

  /* ── 评估维度（权重满分 100；有路缺席时同时给本次实际权重） ── */
  const signalsHtml = verdict.signals.map((s) => {
    const eff = s.effectiveWeight;
    const effText = eff !== undefined && Math.abs(eff - s.weight) > 0.005 ? `${Math.round(eff * 100)}/100` : "—";
    return `
    <tr>
      <td>${esc(s.label)}</td>
      <td>${s.status === "ok" && s.value !== null ? `${Math.round(s.value * 100)}%` : esc(SIGNAL_STATUS_TEXT[s.status])}</td>
      <td>${Math.round(s.weight * 100)}/100</td>
      <td>${effText}</td>
      <td class="muted">${esc(s.note ?? "")}</td>
    </tr>`;
  }).join("");

  /* ── 审校师证据 ── */
  const evidenceGroup = (list: typeof aiEvidence, kind: "ai" | "human") => `
    <div class="ev-group"><div class="ev-label">${kind === "ai" ? "AI 证据" : "人味证据"} ${list.length}</div>
    ${list.map((e) => `
      <div class="ev">
        <b>${esc(e.pattern)}</b> <i>${esc(e.category)}</i>
        ${e.quote ? `<q>${esc(e.quote)}</q>` : ""}
      </div>`).join("")}
    </div>`;

  /* ── 文体指标 ── */
  const stylometry = detection.stylometry;
  const stylometryHtml = stylometry?.measurable && stylometry.metrics.length > 0 ? `
    ${secHead(`文体指标 · 对照人类小说区间${stylometry.outOfBand > 0 ? `（${stylometry.outOfBand} 项偏离）` : ""}`)}
    <table>
      <tr><th>指标</th><th>本次</th><th>人类区间</th><th>偏离</th></tr>
      ${stylometry.metrics.map((m) => `
        <tr>
          <td>${esc(m.label)}</td>
          <td>${m.value}</td>
          <td>${m.humanLow}–${m.humanHigh}</td>
          <td>${m.deviation ? `${m.deviation === "high" ? "偏高" : "偏低"} ${Math.round(m.excess * 100)}%` : "—"}</td>
        </tr>`).join("")}
    </table>` : "";

  /* ── 规则命中 ── */
  const issuesHtml = detection.issues.length > 0 ? `
    ${secHead(`检测发现 ${detection.summary.totalIssues} · 高危 ${detection.summary.highSeverity} · 中 ${detection.summary.mediumSeverity} · 低 ${detection.summary.lowSeverity}`)}
    ${detection.issues.map((issue) => `
      <div class="issue">
        <div>${esc(issue.description)} <span class="sev">${issue.severity}</span></div>
        ${issue.matchedText ? `<div class="muted">「${esc(issue.matchedText)}」</div>` : ""}
        <div class="muted">建议：${esc(issue.suggestion)}</div>
      </div>`).join("")}` : "";

  /* ── 整章文风提示：整章判断、无句子定位，单独一节，不并进上面的命中统计 ── */
  const styleCheck = result.styleCheck;
  const styleHtml = styleCheck?.status === "complete" && styleCheck.findings.length > 0 ? `
    ${secHead(`整章文风提示 ${styleCheck.findings.length}`)}
    ${styleCheck.findings.map((finding) => `
      <div class="issue">
        <div>${esc(finding.description)}</div>
        <div class="muted">建议：${esc(finding.suggestion)}</div>
      </div>`).join("")}
    <p class="muted">整章判断，不定位到具体句子；未计入上方命中统计。</p>` : "";

  /* ── 词汇替换建议 ── */
  const vocabHtml = detection.vocabularyIssues.length > 0 ? `
    ${secHead("词汇替换建议")}
    <table>
      <tr><th>原词</th><th>建议</th><th>次数</th><th>层级</th></tr>
      ${detection.vocabularyIssues.map((v) => `
        <tr><td><s>${esc(v.from)}</s></td><td><b>${esc(v.to)}</b></td><td>×${v.count}</td><td>T${v.tier}</td></tr>`).join("")}
    </table>` : "";

  // 「未发现问题」要把整章文风提示也算进去，否则有提示却显示一切正常。
  const cleanHtml = !judge && detection.issues.length === 0 && detection.vocabularyIssues.length === 0 && !styleHtml
    ? `<p class="pass">√ 本地规则与文体指标未发现问题</p>`
    : "";

  const bandCss = `
  .hero { border-left-color: ${bandColor}; }
  .hero .num, .hero .band b { color: ${bandColor}; }
  .split-h { background: ${bandColorOf("human")}; }
  .split-a { background: ${bandColorOf("ai")}; }
`;

  return `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>天工AI检测报告 · AI 风险 ${verdict.aigcValue !== null ? fmtAiPct(verdict.aigcValue) : "无法判定"} · ${fmtTime(record.createdAt)}</title>
<style>${reportCss()}${bandCss}${tianCss()}
</style>
</head>
<body>
  <h1>天工AI检测报告</h1>
  <div class="meta">检测时间 ${fmtTime(record.createdAt)} · ${Array.from(record.content).length.toLocaleString()} 字
    · 来源 ${record.source === "chapter" ? `写书章节${record.sourceLabel ? `（${esc(record.sourceLabel)}）` : ""}` : "检测页"}</div>

  ${coverageHtml}
  <div class="hero">
    <div class="num"><small>AI 风险</small>${verdict.aigcValue !== null ? fmtAiPct(verdict.aigcValue) : "—"}</div>
    <div class="band">
      <b>${esc(verdict.bandLabel ?? "无法判定")}</b>
      <div class="conf">${aiPct !== null ? `人工特征 ${humanPct}% · AI 风险 ${aiPct}%` : "模型侧信号缺席，无法给出结论"}
        · 人味分 ${detection.score}/100${legacy ? " · 旧版记录" : ""}</div>
    </div>
  </div>
  ${aiPct !== null ? `<div class="split" aria-hidden="true">
    <div class="split-h" style="width:${humanPct}%">人工特征 ${humanPct}%</div>
    <div class="split-a" style="width:${aiPct}%">${aiPct >= 12 ? `AI 风险 ${aiPct}%` : ""}</div>
  </div>` : ""}

  <h2>评估维度（权重满分 100）</h2>
  <table><tr><th>维度</th><th>得分</th><th>权重</th><th>本次实际</th><th>说明</th></tr>${signalsHtml}</table>

  ${verdict.warnings.length > 0 ? `<h2>提示</h2>${verdict.warnings.map((w) => `<div class="muted">· ${esc(w)}</div>`).join("")}` : ""}

  ${judge ? `
    <h2>AI 特征审校师 · 本路送审 ${judge.sampledChars} 字${judge.model ? ` · ${esc(judge.model)}` : ""}${judge.patternDensityPerK !== null ? `（AI 模式 ${judge.patternDensityPerK}/千字）` : ""}</h2>
    ${judge.summary ? `<p>${esc(judge.summary)}</p>` : ""}
    ${aiEvidence.length > 0 ? evidenceGroup(aiEvidence, "ai") : ""}
    ${humanEvidence.length > 0 ? evidenceGroup(humanEvidence, "human") : ""}` : ""}

  ${stylometryHtml}
  ${issuesHtml}
  ${styleHtml}
  ${vocabHtml}
  ${cleanHtml}

  <h2>检测原文</h2>
  <div class="original">${esc(record.content)}</div>

  <div class="foot">
    <span>天工AI检测 · 三路信号融合（规则与文体统计 / 困惑度 / AI 特征审校师）</span>
    <span>报告生成于 ${fmtTime(new Date().toISOString())}</span>
  </div>
</body>
</html>`;
}

function secHead(title: string): string {
  return `<h2>${esc(title)}</h2>`;
}

/* ══════════════════════════════════════════════════════════════════
   朱雀报告（腾讯网关结果）+ 按引擎分发
   ══════════════════════════════════════════════════════════════════ */

/** 下载文件名：引擎 + 档位 + 时间，天工/朱雀同一规则。 */
export function buildDeaiReportFilename(record: DeAiRecordDetail): string {
  const t = new Date(record.createdAt);
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}`;
  const engine = record.engine === "zhuque" ? "朱雀" : "天工";
  return `AI检测报告-${engine}-AI风险${fmtAiPct(record.aigcValue)}-${stamp}.html`;
}

/** 按引擎分发：页面展示什么报告，下载就是什么报告（两种引擎同源）。 */
export function buildRecordReportHtml(record: DeAiRecordDetail): string {
  const { result } = record;
  return isZhuqueResult(result)
    ? buildZhuqueReportHtml(record, result)
    : buildDeaiReportHtml(record, result);
}

/** 朱雀逐段标注后的原文（静态 HTML：mark 上色，无需脚本）。 */
function zhuqueAnnotatedOriginal(record: DeAiRecordDetail, payload: ZhuqueVerdictResponse): string {
  const pieces = layoutAnnotations(record.content, buildZhuqueAnnotations(payload));
  return pieces.map((piece) => piece.annotation
    ? `<mark class="zq-ann is-${piece.annotation.tone}" title="${esc(piece.annotation.title)}">${esc(piece.text)}</mark>`
    : esc(piece.text)).join("");
}

/** 朱雀报告：占比口径 + 逐段判定 + 标注原文，与页面 DeAiZhuqueReport 同源。 */
export function buildZhuqueReportHtml(
  record: DeAiRecordDetail,
  result: ZhuqueVerdictResponse,
): string {
  const pct = Math.round(result.ratioConfidence * 100);
  const band = result.ratioConfidence >= 0.99 ? "ai" : result.ratioConfidence >= 0.5 ? "suspect" : "human";
  const bandColor = bandColorOf(band);
  const bandLabel = BAND_LABEL[band] ?? band;
  const humanPct = Math.round(result.labelsRatio.human * 100);
  const aiPct = Math.round(result.labelsRatio.ai * 100);
  const suspectPct = Math.round(result.labelsRatio.suspect * 100);
  const tokens = result.usage.makersTokens ?? result.usage.totalTokens;

  const segmentsHtml = result.segments.map((segment) => `
    <div class="zq-seg">
      <b style="color:${bandColorOf(segment.tone)}">${esc(BAND_LABEL[segment.tone] ?? segment.tone)} ${Math.min(99, Math.max(1, Math.round(segment.conf * 100)))}%</b>
      <span class="muted">第 ${segment.start + 1}–${segment.end} 字</span>
      <p>${esc(segment.text)}</p>
    </div>`).join("");

  // 标注底色由档位色派生（color-mix），不再引入新的字面量色值。
  const zhuqueCss = `
  .hero { border-left-color: ${bandColor}; }
  .hero .num, .hero .band b { color: ${bandColor}; }
  .split-h { background: ${bandColorOf("human")}; }
  .split-a { background: ${bandColorOf("ai")}; }
  .split-s { background: ${bandColorOf("suspect")}; }
  .zq-seg { padding: 8px 0 10px; border-bottom: 1px dashed rgba(0, 0, 0, .08); }
  .zq-seg b { font-size: 13px; }
  .zq-seg p { margin: 4px 0 0; white-space: pre-wrap; }
  .zq-ann { border-radius: 3px; padding: 0 1px; }
  .zq-ann.is-ai { background: color-mix(in srgb, ${bandColorOf("ai")} 14%, white); border-bottom: 2px solid ${bandColorOf("ai")}; }
  .zq-ann.is-suspect { background: color-mix(in srgb, ${bandColorOf("suspect")} 16%, white); border-bottom: 2px solid ${bandColorOf("suspect")}; }
  .zq-ann.is-human { background: color-mix(in srgb, ${bandColorOf("human")} 14%, white); border-bottom: 2px solid ${bandColorOf("human")}; }
`;

  return `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>朱雀检测报告 · 疑似风险 ${pct}% · ${fmtTime(record.createdAt)}</title>
<style>${reportCss()}${zhuqueCss}
</style>
</head>
<body>
  <h1>朱雀检测报告（腾讯）</h1>
  <div class="meta">检测时间 ${fmtTime(record.createdAt)} · ${Array.from(record.content).length.toLocaleString()} 字
    · 来源 ${record.source === "chapter" ? `写书章节${record.sourceLabel ? `（${esc(record.sourceLabel)}）` : ""}` : "检测页"}</div>

  <div class="hero">
    <div class="num"><small>疑似风险占比</small>${pct}%</div>
    <div class="band">
      <b>${esc(bandLabel)}</b>
      <div class="conf">腾讯朱雀判定 · 模型置信度 ${Math.min(99, Math.max(1, Math.round(result.softmaxConfidence * 100)))}%${tokens !== null ? ` · 本次消耗 ${tokens.toLocaleString()} token` : ""}</div>
    </div>
  </div>
  <div class="split" aria-hidden="true">
    <div class="split-h" style="width:${humanPct}%">${humanPct >= 12 ? `人工 ${humanPct}%` : ""}</div>
    <div class="split-a" style="width:${aiPct}%">${aiPct >= 12 ? `AI ${aiPct}%` : ""}</div>
    <div class="split-s" style="width:${suspectPct}%">${suspectPct >= 12 ? `疑似 ${suspectPct}%` : ""}</div>
  </div>
  <p class="muted">疑似风险占比 = AI + 疑似 AI 内容占比（朱雀口径）。第三方检测针对文本表面，无论分数高低都不能单独证明或否定「由人类创作」。</p>

  ${result.segments.length > 0 ? secHead(`全文分段 · ${result.segments.length} 段`) + segmentsHtml : ""}

  <h2>检测原文（标注视图）</h2>
  <div class="original">${zhuqueAnnotatedOriginal(record, result)}</div>

  <div class="foot">
    <span>天工AI检测 · 朱雀引擎（独立第三方刻度，与天工融合分不互相折算）</span>
    <span>报告生成于 ${fmtTime(new Date().toISOString())}</span>
  </div>
</body>
</html>`;
}
