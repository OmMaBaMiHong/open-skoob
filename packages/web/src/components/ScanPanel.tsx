/** 同一渠道工作区：榜单、扫榜范围与本人报告。 */
import { createPortal } from "react-dom";
import { DesktopCapabilityHeading } from "./DesktopCapabilityHeading";
import { useUiShell } from "../lib/ui-shell";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Radar, Loader2, AlertCircle, Crown, History, X, SlidersHorizontal, BookOpen, Maximize2 } from "lucide-react";
import { fetchHotboards, fetchScanPlatforms, generateScanReport, listScanReports, fetchScanReport, reportFunnelEvents, ApiError,
  type HotboardSnapshot, type ScanPlatform, type ScanReport, type ScanReportSummary, type ScanTopic } from "../lib/api";
import { readAuth } from "../lib/auth-storage";
import { startOAuthLogin } from "../lib/account";
import { matchScanReport, sameScanBoards } from "../lib/scan-report-match";
import { ScanRankings, type ScanRankingsData } from "./ScanRankings";
import { ScanReportContent, formatScanTime, scanTopicSeed } from "./ScanReportContent";
import { Button, ButtonLink } from "./ui/Button";
import { useTianmoScope, readTianmoView, saveTianmoView } from "../lib/tianmo-view";
import "../styles/scan-workspace.css";

interface ScanPanelProps { readonly onPick?: (seed: string) => void }
export function ScanPanel(props: ScanPanelProps) {
  const scope = useTianmoScope();
  return <ScanWorkspace key={scope} scope={scope} {...props} />;
}
function ScanWorkspace({ scope, onPick }: ScanPanelProps & { readonly scope: string }) {
  const desktop = useUiShell() === "desktop";
  const [actionsTarget, setActionsTarget] = useState<HTMLDivElement | null>(null);
  const [platforms, setPlatforms] = useState<ReadonlyArray<ScanPlatform>>([]);
  const [selected, setSelected] = useState(() => readTianmoView(scope).platform ?? "fanqie");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [generating, setGenerating] = useState(false);
  const [snapshots, setSnapshots] = useState<ReadonlyArray<HotboardSnapshot>>([]);
  const [boardLoading, setBoardLoading] = useState(true);
  const [boardError, setBoardError] = useState("");
  const [boardRefresh, setBoardRefresh] = useState(0);
  const [reportRequested, setReportRequested] = useState<string | null>(null);
  const workspace = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    setBoardLoading(true); setBoardError("");
    void fetchHotboards("fiction", { refresh: boardRefresh > 0 }).then(result => {
      if (live) setSnapshots(result.boards);
    }).catch(() => { if (live) setBoardError("榜单同步失败，请重试；已有内容仍可浏览。"); })
      .finally(() => { if (live) setBoardLoading(false); });
    return () => { live = false; };
  }, [boardRefresh]);
  const rankingData = { snapshots, loading: boardLoading, error: boardError, onRefresh: () => setBoardRefresh(value => value + 1) };
  const current = platforms.find(platform => platform.id === selected);
  useEffect(() => {
    let live = true;
    setLoading(true); setError("");
    void fetchScanPlatforms().then(list => {
      if (!live) return;
      setPlatforms(list);
      setSelected(id => list.some(platform => platform.id === id) ? id : list[0]?.id ?? "");
    }).catch(() => { if (live) setError("渠道加载失败，请重试。"); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [reload]);
  function selectPlatform(id: string) {
    if (generating) return;
    setSelected(id); saveTianmoView(scope, { platform: id });
  }
  function showPlatformReport(id: string) {
    if (generating) return;
    selectPlatform(id); setReportRequested(id);
    workspace.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  const channels = !!platforms.length && <nav className="scan-channels" aria-label="选择扫榜渠道"><small>渠道</small>
      {platforms.map(platform => <button key={platform.id} type="button" aria-pressed={selected === platform.id} disabled={generating}
        onClick={() => selectPlatform(platform.id)}>{platform.name}<span>{platform.mode === "long" ? "长篇" : "短篇"}</span></button>)}
    </nav>;
  return <div className={`scan-reader scan-overview${desktop ? " scan-overview--desktop" : ""}`}>
    {desktop && <><DesktopCapabilityHeading artwork="brain" title="天魔扫榜" subtitle="从真实榜单里，找到你的写作方向。" action={<div ref={setActionsTarget} />} />{channels}</>}
    {!!platforms.length && <ScanRankings {...rankingData} platforms={platforms} view="highlights" disabled={generating} onAnalyze={showPlatformReport} />}
    <div className="scan-workspace" ref={workspace}>
    {loading && <p className="scan-status" role="status"><Loader2 size={16} className="spin" /> 正在加载渠道…</p>}
    {error && <div className="page-error" role="alert">{error}<Button onClick={() => setReload(value => value + 1)}>重试</Button></div>}
    {!loading && !error && !platforms.length && <p className="scan-status">暂未接入扫榜渠道</p>}
    {!desktop && channels}
    {current && <ScanChannel key={current.id} platform={current} actionsTarget={desktop ? actionsTarget : null} rankingData={rankingData} reportRequested={reportRequested === current.id} onReportOpened={() => setReportRequested(null)} onPick={onPick} onGenerating={setGenerating} />}
    </div>
  </div>;
}

function ScanChannel({ platform, actionsTarget, rankingData, reportRequested, onReportOpened, onPick, onGenerating }: ScanPanelProps & {
  readonly platform: ScanPlatform; readonly actionsTarget: HTMLElement | null; readonly rankingData: ScanRankingsData; readonly reportRequested: boolean; readonly onReportOpened: () => void; readonly onGenerating: (busy: boolean) => void;
}) {
  const navigate = useNavigate();
  const [boards, setBoards] = useState(() => platform.boards.map(board => board.id));
  const [reports, setReports] = useState<ReadonlyArray<ScanReportSummary>>([]);
  const [report, setReport] = useState<ScanReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [generating, setGenerating] = useState(false);
  const [gateOpen, setGateOpen] = useState(false);
  const [readerOpen, setReaderOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [reload, setReload] = useState(0);
  const request = useRef(0);
  const busy = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const readerBody = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (reportRequested) { setReaderOpen(true); onReportOpened(); }
  }, [reportRequested, onReportOpened]);
  const signedIn = !!readAuth();
  const matched = matchScanReport(reports, platform.id, platform.mode, boards);
  const rangeName = (ids: readonly string[]) => ids.map(id => platform.boards.find(board => board.id === id)?.name?.split("·").pop() ?? id).join("、");

  useEffect(() => {
    let live = true;
    if (!signedIn || !readerOpen) return;
    setLoading(true); setError("");
    void listScanReports(100, { platform: platform.id, mode: platform.mode }).then(list => {
      if (live) setReports(list);
    }).catch(() => { if (live) setError("报告加载失败，请重试。"); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; request.current++; };
  }, [platform.id, platform.mode, reload, signedIn, readerOpen]);

  // 范围变化只匹配报告，不修改正在浏览的榜单；旧详情请求不可覆盖新范围。
  const rangeKey = [...boards].sort().join("|");
  useEffect(() => {
    if (busy.current || !readerOpen) return;
    if (matched) void openReport(matched.id);
    else { request.current++; setReport(null); setLoading(false); }
  }, [matched?.id, rangeKey, reload, readerOpen]);

  useEffect(() => {
    if (!readerOpen) return;
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = overflow; previous?.focus({ preventScroll: true }); };
  }, [readerOpen]);

  async function openReport(id: number) {
    if (busy.current) return;
    const version = ++request.current;
    setLoading(true); setError(""); setReport(null); setHistoryOpen(false);
    try {
      const detail = await fetchScanReport(id);
      if (version !== request.current) return;
      if (detail.platform !== platform.id || detail.mode !== platform.mode || detail.status !== "succeeded") throw new Error("报告不可读");
      setReport(detail);
      readerBody.current?.scrollTo?.({ top: 0 });
      void reportFunnelEvents([{ eventType: "scan_view", subjectType: "scan_report", subjectId: String(detail.id), subjectTitle: `${detail.platform}·${detail.mode}` }]);
    } catch { if (version === request.current) setError("报告加载失败，请重试。"); }
    finally { if (version === request.current) setLoading(false); }
  }
  async function startScan() {
    if (busy.current || !boards.length) return;
    if (!signedIn) { startOAuthLogin(window.location.href); return; }
    const version = ++request.current;
    busy.current = true; setGenerating(true); onGenerating(true); setActionError(""); setLoading(false);
    try {
      const result = await generateScanReport({ platform: platform.id, boardIds: boards });
      if (version !== request.current) return;
      setReport(result); setError(""); setReports(previous => [result, ...previous.filter(entry => entry.id !== result.id)]);
      setHistoryOpen(false); setReaderOpen(true);
      void reportFunnelEvents([{ eventType: "scan_generate", subjectType: "scan_report", subjectId: String(result.id), subjectTitle: `${platform.name}·${result.sampleCount}条` }]);
    } catch (failure) {
      if (version !== request.current) return;
      if (failure instanceof ApiError && failure.code === "MEMBERSHIP_REQUIRED") { setReaderOpen(false); setGateOpen(true); }
      else setActionError(failure instanceof Error ? failure.message : "扫榜分析失败，请重试。");
    } finally { busy.current = false; setGenerating(false); onGenerating(false); }
  }
  function useTopic(topic: ScanTopic) {
    if (!report) return;
    void reportFunnelEvents([{ eventType: "scan_topic_click", subjectType: "scan_topic", subjectId: String(report.id), subjectTitle: topic.title }]);
    const seed = scanTopicSeed(topic, report, platform.name);
    setReaderOpen(false);
    if (onPick) onPick(seed);
    else navigate("/create?tianmo=scan", { state: { scanSeed: seed } });
  }
  const hasSamples = platform.boards.some(board => boards.includes(board.id) && board.sampleCount > 0);
  const actions = <div className="scan-channel-actions"><Button pill onClick={event => { event.currentTarget.focus({ preventScroll: true }); setReaderOpen(true); }}><History size={18} />查看报告</Button><Button pill variant="primary" disabled={generating || !hasSamples} onClick={() => void startScan()}>{generating ? <Loader2 size={18} className="spin" /> : <Radar size={18} />}{generating ? "正在扫榜…" : "开始扫榜"}</Button></div>;
  return <section className="scan-channel" aria-label={`${platform.name}扫榜工作区`}>
    {generating && <p className="scan-status" role="status">正在分析所选榜单，完成后自动打开报告。关闭阅读层不会中断生成。</p>}
    {actionError && <div className="page-error" role="alert"><AlertCircle size={14} />{actionError}<Button disabled={generating} onClick={() => void startScan()}>重试扫榜</Button></div>}
    {actionsTarget && createPortal(actions, actionsTarget)}
    <ScanRankings {...rankingData} platforms={[platform]} view="ranking" onAnalyze={() => setReaderOpen(true)} actions={actionsTarget ? undefined : actions} />
    {readerOpen && <dialog ref={dialog} className="scan-report-drawer" aria-labelledby="scan-reader-title" onCancel={() => setReaderOpen(false)} onClick={event => { if (event.target === event.currentTarget) setReaderOpen(false); }}>
      <header className="scan-drawer-head"><div><p className="scan-muted">{platform.name} · {platform.mode === "long" ? "长篇" : "短篇"}</p><h2 id="scan-reader-title">扫榜报告</h2></div><Button variant="ghost" aria-label="关闭扫榜报告" onClick={() => setReaderOpen(false)}><X size={20} /></Button></header>
      <div className="scan-drawer-body" ref={readerBody}>
    <div className="scan-channel-scope"><details className="scan-scope"><summary><SlidersHorizontal size={13} /> 下次扫榜范围 <span>{boards.length === platform.boards.length ? `本渠道全部 ${boards.length} 个榜单` : `已选 ${boards.length} 个榜单`}</span></summary>
      <div className="scan-scope-boards">{platform.boards.map(board => <label key={board.id}><input type="checkbox" checked={boards.includes(board.id)} disabled={generating} onChange={event => setBoards(previous => event.target.checked ? [...previous, board.id] : previous.filter(id => id !== board.id))} /><span>{board.name?.split("·").pop() ?? board.id}</span><small>{board.sampleCount} 条{board.sparse ? " · 样本较少" : ""}</small></label>)}</div>
      {!boards.length && <p role="status">请至少选择一个榜单。</p>}
    </details></div>

        {signedIn && <div className="scan-report-tools"><Button size="sm" disabled={loading || generating} aria-expanded={historyOpen} onClick={() => setHistoryOpen(value => !value)}><History size={14} /> 历史报告</Button>
          {report && matched && report.id !== matched.id && <Button size="sm" disabled={loading || generating} onClick={() => void openReport(matched.id)}>返回当前范围</Button>}
          {report && <ButtonLink size="sm" href={`/scan?report=${report.id}`} target="_blank" rel="noreferrer"><Maximize2 size={14} /> 完整阅读</ButtonLink>}
        </div>}
        {historyOpen && <section className="scan-history-list" aria-label="本渠道历史报告">{!reports.length ? <p className="scan-muted">还没有历史报告。</p> : reports.map(entry => <button key={entry.id} className={`scan-history-item ${report?.id === entry.id ? "is-on" : ""}`} disabled={entry.status !== "succeeded" || generating} onClick={() => void openReport(entry.id)}><strong>{formatScanTime(entry.createdAt)}<span>{entry.status === "succeeded" ? "已完成" : "生成失败"}</span></strong><p>{entry.overview || "本次未生成可用摘要"}</p><small>{rangeName(entry.boardIds)} · {entry.sampleCount} 条样本</small></button>)}</section>}
        {loading && <p className="scan-status" role="status"><Loader2 size={16} className="spin" /> 正在读取报告…</p>}
        {error && <div className="page-error" role="alert">{error}<Button disabled={generating} onClick={() => setReload(value => value + 1)}>重试</Button></div>}
        {report && <><p className="scan-muted">{formatScanTime(report.createdAt)} · {report.sampleCount} 条样本 · {report.id === matched?.id ? "当前范围最新可用" : "历史版本"}</p>
          {!sameScanBoards(report.boardIds, boards) && <p className="scan-quality">{boards.length > 0 && boards.every(id => report.boardIds.includes(id)) ? "渠道综合报告，包含所选榜单" : "历史报告范围与下次扫榜范围不同"}</p>}
          <ScanReportContent report={report} platform={platform} onUse={useTopic} /></>}
        {!loading && !report && !error && <div className="scan-empty"><BookOpen size={25} /><h3>{signedIn ? "当前范围还没有可用报告" : "登录查看我的报告"}</h3><p>{signedIn ? "可查看历史报告，或消耗自己的 Token 分析所选榜单。" : "榜单可直接浏览；登录后按自己的模型用量生成分析。"}</p><Button variant="primary" disabled={generating || (signedIn && !hasSamples)} onClick={() => { if (signedIn) void startScan(); else startOAuthLogin(window.location.href); }}>{signedIn ? generating ? "正在扫榜…" : "开始扫榜" : "登录查看"}</Button></div>}
        {generating && <p className="scan-status" role="status"><Loader2 size={16} className="spin" /> 正在生成新报告，可关闭后继续浏览。</p>}
        {actionError && <div className="page-error" role="alert">{actionError}<Button disabled={generating} onClick={() => void startScan()}>重试扫榜</Button></div>}
      </div>
    </dialog>}
    {gateOpen && <div className="ch-gate" onClick={() => setGateOpen(false)}><div className="ch-gate-box" role="dialog" aria-modal="true" aria-label="扫榜功能权限" onClick={event => event.stopPropagation()}><div className="ch-gate-title"><Crown size={16} /> 当前扫榜功能需要对应权益</div><p className="ch-gate-desc">当前运营配置限制了扫榜生成权限，请查看对应会员权益。</p><div className="ch-gate-actions"><Button onClick={() => setGateOpen(false)}>取消</Button><Button variant="primary" onClick={() => navigate("/pricing?from=scan")}>开通会员</Button></div></div></div>}
  </section>;
}
