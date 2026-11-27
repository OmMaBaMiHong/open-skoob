/** 检测与改写工作区：首页子 tab 与独立检测入口共用。 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown, Download, History, Loader2, Trash2, PencilLine, Eraser,
  AlertTriangle, RefreshCw, Zap, Copy, Check, Crown, RotateCcw, ScanText, FileText,
} from "lucide-react";
import { DeAiReport, fmtAiPct } from "../components/DeAiReport";
import { DeAiZhuqueReport } from "../components/DeAiZhuqueReport";
import { DeAiAnnotatedText } from "../components/DeAiAnnotatedText";
import { DeAiVerdictChart, buildVerdictSummary } from "../components/DeAiVerdictChart";
import { IconButton } from "../components/ui/IconButton";
import { buildTianAnnotations, buildZhuqueAnnotations } from "../lib/deai-annotations";
import {
  listDeAiRecords, getDeAiRecord, deleteDeAiRecord, deAiVerdict, deAiZhuque, deAiRewrite,
  type DeAiRecordItem, type DeAiRecordDetail, type DeAiBand, type DeAiEngine,
  type DeAiVerdictResponse, type ZhuqueVerdictResponse, type DeAiRewriteResult,
  isZhuqueResult,
} from "../lib/api";
import { buildRecordReportHtml, buildDeaiReportFilename } from "../lib/deai-report";
import { Button } from "../components/ui/Button";
import "../styles/deai-workbench.css";
import { useFeatureAllowed } from "../hooks/use-features";
import { readAuth } from "../lib/auth-storage";
import { startOAuthLogin } from "../lib/account";
import { useMembership } from "../hooks/use-membership";
import { Link } from "react-router-dom";
import { readOAuthDraft, useOAuthDraft } from "../hooks/use-oauth-draft";

const SAMPLE_HEAVY = "综上所述，这不仅是一个具有重大历史意义的时刻，而且彻底改变了一切。值得注意的是，他深入探讨了这个问题，这无疑是非常重要的。首先我们要明确，其次我们要深入分析，最后我们要全面总结。";
const SAMPLE_LIGHT = "夜色像一块浸透了墨的绒布，缓缓覆上城市的肩膀。他的心仿佛一口枯井，投进再多的往事也听不见回声。雨点敲打着屋檐——那声音急促而疏离，像是某人在远方急急翻着一本旧账。她站在门口，神情恍如一尊被岁月打磨过的石像，安静得近乎固执。那一刻他忽然明白——有些告别，从来不需要仪式，就像潮水退去，从不与沙滩商量。";
const SAMPLE_HUMAN = "他站在门口，像是被什么东西钉住了。雨水顺着屋檐滴下来，砸在青石板上。他忽然明白了，这一刻他终于懂得了什么是命运。不是书上写的那种命运——是更小、更具体的东西：一张车票，一句没说出口的话。老陈在里屋咳嗽了两声，骂了句什么，没听清。外头的雨更大了，他没动。";

const SAMPLES: ReadonlyArray<{ label: string; text: string }> = [
  { label: "示例 · AI 味重", text: SAMPLE_HEAVY },
  { label: "示例 · AI 味轻", text: SAMPLE_LIGHT },
  { label: "示例 · 人写风格", text: SAMPLE_HUMAN },
];

const BAND_TEXT: Record<DeAiBand, string> = { human: "人工特征", suspect: "疑似 AI", ai: "AI 特征" };
const ENGINE_TEXT: Record<DeAiEngine, string> = { tian: "天工", zhuque: "朱雀" };

const ENGINES: ReadonlyArray<{ id: DeAiEngine; name: string; desc: string }> = [
  { id: "tian", name: "天工融合检测（默认）", desc: "自研三路融合 · 修改建议 · 一键改写" },
  { id: "zhuque", name: "朱雀 · 腾讯", desc: "官方 AIGC 检测 · 原文逐段标注" },
];

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function isToday(iso: string): boolean {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return false;
  const now = new Date();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

/** 右栏正在展示什么：本次检测结果，或某条留档的回放。 */
type ActiveView = { kind: "current" } | { kind: "record"; id: string };

export function DeAiPage() {
  // 订阅身份变化；用已交接的凭证分隔个人数据，不能因会员查询完成重挂并丢草稿。
  useMembership();
  return <DeAiPageInner key={readAuth()?.userId ?? "anonymous"} />;
}

function DeAiPageInner() {
  const [draft] = useState(() => readOAuthDraft<{ content: string; engine: DeAiEngine }>("deai"));
  const [engine, setEngine] = useState<DeAiEngine>(draft?.engine === "zhuque" ? "zhuque" : "tian");
  const [menuOpen, setMenuOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveFilter, setArchiveFilter] = useState<"all" | DeAiEngine>("all");
  const [content, setContent] = useState(typeof draft?.content === "string" ? draft.content : "");
  const [viewMode, setViewMode] = useState<"edit" | "annotated">("edit");
  const [results, setResults] = useState<{ tian: DeAiVerdictResponse | null; zhuque: ZhuqueVerdictResponse | null }>({ tian: null, zhuque: null });
  const [detectedContent, setDetectedContent] = useState<Record<DeAiEngine, string>>({ tian: "", zhuque: "" });
  const [loading, setLoading] = useState(false);
  const [rewriting, setRewriting] = useState(false);
  const [rewrite, setRewrite] = useState<DeAiRewriteResult | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useOAuthDraft("deai", { content, engine }, setError);
  const [memberLocked, setMemberLocked] = useState(false);

  const [records, setRecords] = useState<ReadonlyArray<DeAiRecordItem> | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [active, setActive] = useState<ActiveView>({ kind: "current" });
  const [recordDetail, setRecordDetail] = useState<DeAiRecordDetail | null>(null);
  const [recordLoading, setRecordLoading] = useState(false);
  const [recordError, setRecordError] = useState<string | null>(null);

  const membership = useMembership();
  const canUse = useFeatureAllowed("deai.check");
  const canRewrite = useFeatureAllowed("deai.rewrite.tool");
  const runRef = useRef<HTMLDivElement | null>(null);
  const archRef = useRef<HTMLDivElement | null>(null);

  const refreshRecords = useCallback(() => {
    const identity = readAuth();
    if (!identity) return Promise.resolve();
    return listDeAiRecords()
      .then((r) => { if (readAuth()?.token === identity.token) { setRecords(r); setListError(null); } })
      .catch((e) => { if (readAuth()?.token === identity.token) setListError((e as Error).message); });
  }, []);

  useEffect(() => { if (membership.loggedIn) void refreshRecords(); }, [membership.loggedIn, refreshRecords]);

  // 引擎菜单 / 留档册目：点外面或 Esc 关闭。
  useEffect(() => {
    if (!menuOpen && !archiveOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuOpen && runRef.current?.contains(target)) return;
      if (archiveOpen && archRef.current?.contains(target)) return;
      setMenuOpen(false);
      setArchiveOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setMenuOpen(false); setArchiveOpen(false); }
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen, archiveOpen]);

  const result = engine === "tian" ? results.tian : results.zhuque;
  const canAnnotate = result !== null && detectedContent[engine] === content && content.length > 0;
  const stale = result !== null && detectedContent[engine] !== content;
  const needsRewrite = engine === "tian" && results.tian !== null
    && (results.tian.verdict.band === "suspect" || results.tian.verdict.band === "ai" || !results.tian.detection.passed);

  const todayCount = useMemo(() => (records ?? []).filter((r) => isToday(r.createdAt)).length, [records]);
  const todayZhuque = useMemo(() => (records ?? []).filter((r) => isToday(r.createdAt) && (r.engine ?? "tian") === "zhuque").length, [records]);

  const updateContent = useCallback((next: string) => {
    setContent(next);
    setRewrite(null);
  }, []);

  const loadRecord = useCallback(async (id: string) => {
    setRecordLoading(true);
    setRecordError(null);
    setRecordDetail(null);
    try {
      setRecordDetail(await getDeAiRecord(id));
    } catch (e) {
      setRecordError((e as Error).message);
    } finally {
      setRecordLoading(false);
    }
  }, []);

  const openRecord = useCallback((id: string) => {
    setActive({ kind: "record", id });
    setArchiveOpen(false);
    void loadRecord(id);
  }, [loadRecord]);

  const handleDetect = useCallback(async () => {
    if (!content.trim() || loading || membership.loading) return;
    if (!readAuth()) { startOAuthLogin(window.location.href); return; }
    if (!canUse) { setMemberLocked(true); return; }
    setLoading(true);
    setError(null);
    setMemberLocked(false);
    setRewrite(null);
    try {
      if (engine === "tian") {
        const out = await deAiVerdict(content, { source: "page" });
        setResults((prev) => ({ ...prev, tian: out }));
      } else {
        const out = await deAiZhuque(content, { source: "page" });
        setResults((prev) => ({ ...prev, zhuque: out }));
      }
      setDetectedContent((prev) => ({ ...prev, [engine]: content }));
      setViewMode("annotated");
      setActive({ kind: "current" });
      await refreshRecords();
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === "MEMBERSHIP_REQUIRED") setMemberLocked(true);
      else setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [content, loading, engine, membership.loading, canUse, refreshRecords]);

  const handleRewrite = useCallback(async () => {
    if (!content.trim() || rewriting || membership.loading) return;
    if (!readAuth()) { startOAuthLogin(window.location.href); return; }
    if (!canRewrite) { setMemberLocked(true); return; }
    setRewriting(true);
    setError(null);
    setMemberLocked(false);
    try {
      setRewrite(await deAiRewrite(content));
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === "MEMBERSHIP_REQUIRED") setMemberLocked(true);
      else setError(err.message);
    } finally {
      setRewriting(false);
    }
  }, [content, rewriting, membership.loading, canRewrite]);

  const copyRewrite = useCallback(async () => {
    if (!rewrite) return;
    await navigator.clipboard.writeText(rewrite.rewritten).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, [rewrite]);

  const annotations = useMemo(() => {
    if (!canAnnotate) return [];
    if (engine === "tian" && results.tian) return buildTianAnnotations(results.tian, content);
    if (engine === "zhuque" && results.zhuque) return buildZhuqueAnnotations(results.zhuque);
    return [];
  }, [canAnnotate, engine, results, content]);

  const removeRecord = useCallback(async (id: string) => {
    if (!window.confirm("删除这条检测记录？删除后不可恢复。")) return;
    try {
      await deleteDeAiRecord(id);
      setRecords((prev) => prev?.filter((r) => r.id !== id) ?? prev);
      if (active.kind === "record" && active.id === id) setActive({ kind: "current" });
    } catch (e) {
      window.alert(`删除失败：${(e as Error).message}`);
    }
  }, [active]);

  const downloadRecord = useCallback((d: DeAiRecordDetail) => {
    const html = buildRecordReportHtml(d);
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = buildDeaiReportFilename(d);
    a.click();
    URL.revokeObjectURL(url);
  }, []);

  const archiveRows = useMemo(() => {
    if (records === null) return null;
    return archiveFilter === "all" ? records : records.filter((r) => (r.engine ?? "tian") === archiveFilter);
  }, [records, archiveFilter]);

  const archiveCounts = useMemo(() => {
    const all = records ?? [];
    return {
      all: all.length,
      tian: all.filter((r) => (r.engine ?? "tian") === "tian").length,
      zhuque: all.filter((r) => (r.engine ?? "tian") === "zhuque").length,
    };
  }, [records]);

  return (
    <div className="deai-page is-work deai-workbench">
      <header className="deai-workbench-head">
        <div>
          <span className="deai-eyebrow">正文审校 · AI 检测</span>
          <h1>让文字，更有<em>人味</em></h1>
          <p>检查 AI 痕迹，定位问题段落，再打磨你的故事。{!membership.loggedIn && "可以先输入或查看示例，开始检测时再授权登录。"}</p>
        </div>
        <span className="deai-access-note"><Zap size={14} /> {!membership.loggedIn ? "登录后按用量使用" : canUse && canRewrite ? "检测与改写无需会员" : "按账户权益使用"}</span>
      </header>
      <div className="deai-work">
        {/* ── ① 原文 ── */}
        <section className="deai-card deai-work-left" aria-label="待检测原稿">
          <div className="deai-section-head">
            <div><span className="deai-section-number">01</span><h2>你的原稿</h2></div>
            <span className="deai-engine-label">{ENGINE_TEXT[engine]}检测</span>
          </div>
          <div className="deai-samples">
            {SAMPLES.map((sample) => (
              <button key={sample.label} type="button" className="deai-sample-chip" onClick={() => updateContent(sample.text)}>
                {sample.label}
              </button>
            ))}
          </div>

          {viewMode === "annotated" && canAnnotate ? (
            <div className="deai-editor">
              <div className="deai-editor-tools">
                <IconButton size="xs" variant="ghost" title="返回编辑" onClick={() => setViewMode("edit")}>
                  <PencilLine size={13} />
                </IconButton>
              </div>
              <DeAiAnnotatedText content={content} annotations={annotations} />
            </div>
          ) : (
            <textarea
              className="deai-input is-work"
              value={content}
              onChange={(e) => updateContent(e.target.value)}
              aria-label="待检测正文"
              placeholder="把一章故事放在这里。检测后，我们会在原文中标出值得打磨的地方。"
              rows={14}
            />
          )}

          <div className="deai-card-bar">
            <span className="deai-bar-count">{content.length.toLocaleString()} 字</span>
            <Button size="sm" disabled={!content} onClick={() => updateContent("")}>
              <Eraser size={13} /> 清空
            </Button>
            {stale && <span className="deai-bar-warn">已修改，报告为修改前结果</span>}
            {viewMode === "annotated" && !stale && <span className="deai-bar-warn is-ok">问题已标在原文上</span>}
            <span className="deai-bar-today">
              {membership.loggedIn && <>今日 {todayCount} 次{todayZhuque > 0 ? ` · 朱雀 ${todayZhuque}` : ""}</>}
            </span>
            <div className="deai-run" ref={runRef}>
              <Button variant="primary" onClick={() => void handleDetect()} disabled={loading || membership.loading || !content.trim()}>
                {loading ? <RefreshCw size={14} className="spin" /> : <Zap size={14} />}
                {loading ? "检测中…" : !membership.loggedIn ? "登录后检测" : `开始检测 · ${ENGINE_TEXT[engine]}`}
              </Button>
              <button
                type="button" className="deai-run-caret" aria-label="切换检测引擎"
                aria-expanded={menuOpen} disabled={loading}
                onClick={() => setMenuOpen((open) => !open)}
              >
                <ChevronDown size={14} />
              </button>
              {menuOpen && (
                <div className="deai-run-menu" role="menu">
                  {ENGINES.map((item) => (
                    <button
                      key={item.id} type="button" role="menuitemradio" aria-checked={engine === item.id}
                      className={`deai-run-item ${engine === item.id ? "is-active" : ""}`}
                      onClick={() => { setEngine(item.id); setMenuOpen(false); }}
                    >
                      <b>{item.name}</b>
                      {engine === item.id && <Check size={13} />}
                      <i>{item.desc}</i>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          <p className="deai-billing-note">模型调用按当前配置计费，检测结果供写作审校参考。</p>

          {loading && <div className="deai-progress" role="status">正在检测，请勿重复提交…</div>}
          {error && <div className="deai-error"><AlertTriangle size={13} /> {error}</div>}
          {membership.loggedIn && (memberLocked || (!membership.loading && !canUse)) && (
            <div className="deai-locked">
              <Crown size={14} />
              <span>当前功能需要对应权益。<Link to="/pricing">开通会员</Link> 后使用。</span>
            </div>
          )}

          {rewrite && (
            <div className="deai-sec deai-rewrite">
              <div className="deai-sec-t">
                改写结果（人味分 {rewrite.improvement >= 0 ? "+" : ""}{rewrite.improvement} → {rewrite.newScore}/100，改写后请重新检测）
              </div>
              <div className="deai-rewritten">{rewrite.rewritten}</div>
              <div className="deai-actions" style={{ marginTop: 8 }}>
                <Button size="sm" onClick={() => void copyRewrite()}>
                  {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "已复制" : "复制"}
                </Button>
                <Button size="sm" variant="primary" onClick={() => updateContent(rewrite.rewritten)}>
                  替换原稿
                </Button>
              </div>
            </div>
          )}
        </section>

        {/* ── ② 检测报告：永远只显示一份；右上角「留档」按钮开册目 ── */}
        <section className="deai-card deai-pane-report" aria-label="检测报告" aria-busy={loading || recordLoading}>
          <div className="deai-report-head">
            <div className="deai-report-heading">
              <div><span className="deai-section-number">02</span><h2>检测报告</h2></div>
              <span className="deai-report-mode">{active.kind === "record"
                ? `留档回放 · ${recordDetail ? fmtTime(recordDetail.createdAt) : ""}`
                : "本次检测"}</span>
            </div>

            {active.kind === "current" && engine === "tian" && results.tian !== null && needsRewrite && (
              <Button size="sm" variant="primary" onClick={() => void handleRewrite()} disabled={rewriting}>
                {rewriting ? <RefreshCw size={13} className="spin" /> : <RefreshCw size={13} />}
                {rewriting ? "改写中…" : "一键改写"}
              </Button>
            )}
            {active.kind === "record" && (
              <div className="deai-report-actions">
                <Button size="sm" variant="secondary" onClick={() => setActive({ kind: "current" })}>
                  <RotateCcw size={13} /> 返回本次
                </Button>
                {recordDetail && (
                  <>
                    <IconButton size="sm" variant="secondary" title="下载报告" onClick={() => downloadRecord(recordDetail)}>
                      <Download size={14} />
                    </IconButton>
                    <IconButton size="sm" variant="danger" title="删除留档" onClick={() => void removeRecord(recordDetail.id)}>
                      <Trash2 size={14} />
                    </IconButton>
                  </>
                )}
              </div>
            )}

            {/* 留档按钮 + 册目下拉（右上角，点选载入中栏） */}
            <div className="deai-arch" ref={archRef}>
              <button
                type="button" className="deai-arch-toggle" aria-expanded={archiveOpen}
                onClick={() => { if (!readAuth()) { startOAuthLogin(window.location.href); return; } setArchiveOpen((open) => !open); }}
              >
                <History size={14} /> {membership.loggedIn ? `留档 ${records?.length ?? 0}` : "登录查看留档"}
                <ChevronDown size={13} className={archiveOpen ? "is-open" : ""} />
              </button>
              {archiveOpen && (
                <div className="deai-arch-panel" role="menu">
                  <div className="deai-arch-filters">
                    {([
                      { id: "all" as const, label: `全部 ${archiveCounts.all}` },
                      { id: "tian" as const, label: `天工 ${archiveCounts.tian}` },
                      { id: "zhuque" as const, label: `朱雀 ${archiveCounts.zhuque}` },
                    ]).map((f) => (
                      <button
                        key={f.id} type="button"
                        className={`deai-filter-chip ${archiveFilter === f.id ? "is-active" : ""}`}
                        onClick={() => setArchiveFilter(f.id)}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                  <div className="deai-arch-list">
                    {listError && <p className="deai-error" role="alert">{listError}</p>}
                    {archiveRows === null && !listError && <p className="deai-hist-empty">正在读取检测记录…</p>}
                    {archiveRows !== null && archiveRows.length === 0 && (
                      <p className="deai-hist-empty">还没有留档。左边测一次，这里就会存一条。</p>
                    )}
                    {archiveRows !== null && archiveRows.map((r) => {
                      const recordEngine = r.engine ?? "tian";
                      const isActive = active.kind === "record" && active.id === r.id;
                      return (
                        <button
                          key={r.id} type="button" role="menuitem"
                          className={`deai-hist-row ${isActive ? "is-active" : ""}`}
                          onClick={() => openRecord(r.id)}
                        >
                          <span className="deai-hist-row-top">
                            <span className={`deai-rec-engine is-${recordEngine}`}>{ENGINE_TEXT[recordEngine]}</span>
                            {r.band && <span className={`deai-hist-band is-${r.band}`}>{BAND_TEXT[r.band]}</span>}
                            {r.aigcValue !== null && <span className="deai-hist-num">{fmtAiPct(r.aigcValue)}</span>}
                            <span className="deai-hist-time">{fmtTime(r.createdAt)}</span>
                          </span>
                          <span className="deai-hist-row-sub">{r.excerpt}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>

          {loading && (
            <div className="deai-right-empty">
              <Loader2 size={18} className="spin" />
              <p>正在检测，报告生成后展示在这里…</p>
            </div>
          )}

          {!loading && active.kind === "current" && result === null && (
            <div className="deai-report-empty">
              <span className="deai-empty-icon"><ScanText size={32} strokeWidth={1.5} /></span>
              <h3>读懂文字里的 AI 痕迹</h3>
              <p>粘贴原稿，或从左侧选一个示例开始。<br />完成检测后，你会在这里看到：</p>
              <ul>
                <li><FileText size={16} /><span>整体判定与风险占比</span></li>
                <li><PencilLine size={16} /><span>原文标注与问题分析</span></li>
                <li><RefreshCw size={16} /><span>天工检测的修改建议与改写</span></li>
              </ul>
              <span className="deai-empty-foot">报告自动留档，随时回来对照修改。</span>
            </div>
          )}

          {!loading && active.kind === "current" && result !== null && (
            <>
              <DeAiVerdictChart summary={buildVerdictSummary(result)} />
              <div className="deai-panel-sec">
                {engine === "tian" && results.tian !== null && <DeAiReport result={results.tian} compact />}
                {engine === "zhuque" && results.zhuque !== null && <DeAiZhuqueReport result={results.zhuque} compact />}
              </div>
            </>
          )}

          {!loading && active.kind === "record" && (
            <>
              {recordLoading && (
                <div className="deai-right-empty">
                  <Loader2 size={18} className="spin" />
                  <p>读取留档报告…</p>
                </div>
              )}
              {recordError && <div className="deai-error"><AlertTriangle size={13} /> {recordError}</div>}
              {recordDetail && (
                <>
                  <DeAiVerdictChart summary={buildVerdictSummary(recordDetail.result)} />
                  <div className="deai-panel-sec">
                    {isZhuqueResult(recordDetail.result)
                      ? <DeAiZhuqueReport result={recordDetail.result} compact />
                      : <DeAiReport result={recordDetail.result} compact />}
                  </div>
                  <div className="deai-panel-sec">
                    <div className="deai-sec-t">检测原文 · 标注回放</div>
                    {isZhuqueResult(recordDetail.result)
                      ? <DeAiAnnotatedText content={recordDetail.content} annotations={buildZhuqueAnnotations(recordDetail.result)} />
                      : <DeAiAnnotatedText content={recordDetail.content} annotations={buildTianAnnotations(recordDetail.result, recordDetail.content)} />}
                  </div>
                </>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
