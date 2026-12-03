import { LibraryBatchDelete, LibraryWorkSelection } from "./LibraryBatchDelete";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Archive, BookOpen, ChevronRight, Download, Gift, Globe, Loader2, MoreHorizontal, Pause, Plus, RotateCcw, Search, Share2, ShieldCheck, Sparkles, Trash2 } from "lucide-react";
import { fetchJson, pauseDeconstruction, replayDeconstructionProfiles, type DeconstructionSummary, type LibrarySource } from "../lib/api";
import { Button, buttonClass } from "./ui/Button";
import { IconButton } from "./ui/IconButton";
import { LibraryResultsToolbar } from "./LibraryResultsToolbar";
import { LibraryWorkRow } from "./LibraryWorkRow";
import { CloudLibraryWorkMenu } from "./LibraryWorkMenu";
import { DeconstructionBookCreationDialog } from "./DeconstructionBookCreationDialog";
import { LibraryDownloadDialog } from "./LibraryDownloadDialog";
import type { LibraryDirectoryCard } from "../lib/library-directory";
import "./DeconstructionRecordList.css";
import type { PublicationState } from "./DeconstructionPublicSwitch";

const DeconShareDialog = lazy(() => import("./DeconShareDialog").then(module => ({ default: module.DeconShareDialog })));

export interface DeconstructionRecord extends Omit<DeconstructionSummary, "failedReason"> {
  deletedAt: string | null;
  hasCompleted: boolean;
  canDeletePermanently?: boolean;
  canManage: boolean;
  public?: boolean;
  canPublish?: boolean;
  publicationLocked?: boolean;
  deleting: boolean;
  templateOnly: boolean;
  coverUrl?: string | null;
  updatedAt?: string | null;
  graphId?: string | null;
}
type RecordDirectory = { records: DeconstructionRecord[]; cloudOrigin?: string };
export const DECONSTRUCTION_RECORD_FILTERS = [["all", "全部"], ["ready", "已完成"], ["attention", "待处理"], ["deleted", "已删除"]] as const;
type Tab = typeof DECONSTRUCTION_RECORD_FILTERS[number][0];
type Action = "trash" | "delete" | "restore" | "publication" | "stop" | "replay" | "share";
type PublicationOffer = Pick<PublicationState, "reward" | "bounty">;
const completed = (row: DeconstructionRecord) => row.hasCompleted;
const running = (row: DeconstructionRecord) => !row.paused && (row.status === "running" || row.status === "pending");

function status(row: DeconstructionRecord) {
  if (row.deleting) return { label: "删除中", tone: "muted" };
  if (completed(row)) return { label: "已完成", tone: "ready" };
  if (row.paused) return { label: "已暂停", tone: "muted" };
  if (row.status === "failed" || (row.status === "running" && row.idleMs !== null && row.idleMs > 30 * 60_000)) return { label: "已中断", tone: "attention" };
  return { label: row.status === "running" ? "拆书中" : "待执行", tone: "running" };
}

interface DeconstructionLibraryOptions {
  embedded?: boolean;
  refresh?: number;
  librarySource?: LibrarySource;
  enabled?: boolean;
  statusFilter?: "ready" | "paused" | "running" | "attention";
  filter?: Tab;
}

export function useDeconstructionLibrary({ embedded = false, refresh = 0, filter, librarySource, enabled = true, statusFilter }: DeconstructionLibraryOptions) {
  const [rows, setRows] = useState<DeconstructionRecord[]>([]);
  const [cloudOrigin, setCloudOrigin] = useState<string>();
  const [standaloneTab, setStandaloneTab] = useState<Tab>("all");
  const tab = filter ?? standaloneTab;
  const [search, setSearch] = useState("");
  const [batch, setBatch] = useState(false);
  const [selected, setSelected] = useState(new Set<string>());
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [menu, setMenu] = useState<{ row: DeconstructionRecord; anchor: HTMLButtonElement } | null>(null);
  const [confirmation, setConfirmation] = useState<{ row: DeconstructionRecord; action: Action; offer?: PublicationOffer } | null>(null);
  const [creation, setCreation] = useState<{ book: DeconstructionRecord; cloudOrigin?: string } | null>(null);
  const [shareRow, setShareRow] = useState<DeconstructionRecord | null>(null);
  const [downloadRow, setDownloadRow] = useState<DeconstructionRecord | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const generation = useRef(0);
  const inFlight = useRef<{ path: string; data: Promise<RecordDirectory> } | null>(null);
  const working = useRef(false);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const [params] = useSearchParams();
  const query = embedded ? params.get("q") ?? "" : search;
  const navigate = useNavigate();
  const deleted = tab === "deleted";

  const load = useCallback(async () => {
    const request = ++generation.current;
    setLoading(true);
    setError("");
    const query = new URLSearchParams({ deleted: String(deleted), include: "cover" });
    if (librarySource) query.set("librarySource", librarySource);
    const path = `/deconstruction-records?${query}`;
    let pending = inFlight.current;
    if (!pending || pending.path !== path) {
      pending = { path, data: fetchJson<RecordDirectory>(path, { cache: "no-store" }) };
      inFlight.current = pending;
    }
    try {
      const data = await pending.data;
      if (request === generation.current) { setRows(data.records); setCloudOrigin(data.cloudOrigin); setSelected(new Set()); setError(""); }
    } catch (cause) {
      if (request === generation.current) setError(librarySource === "cloud" && cause instanceof Error
        ? cause.message : "暂时无法读取拆书记录，请重试。");
    } finally {
      if (inFlight.current === pending) inFlight.current = null;
      if (request === generation.current) setLoading(false);
    }
  }, [deleted, librarySource]);

  useEffect(() => {
    setRows([]);
    if (!enabled) { setLoading(false); setError(""); return; }
    void load();
    return () => { generation.current++; };
  }, [enabled, load, refresh]);
  useEffect(() => { setSelected(new Set()); }, [query]);
  useEffect(() => {
    setSelected(new Set()); setBatch(false); setMenu(null); setActionError("");
  }, [tab, statusFilter]);

  const bookFilter = params.get("book");
  useEffect(() => {
    if (enabled && bookFilter) navigate(`/deconstruction/${encodeURIComponent(bookFilter)}`, { replace: true });
  }, [bookFilter, enabled, navigate]);

  function choose(row: DeconstructionRecord, action: Action, offer?: PublicationOffer) {
    returnFocus.current = menu?.anchor ?? null;
    setMenu(null); setActionError("");
    if (action === "restore") void perform(row, action);
    else if (action === "share") setShareRow(row);
    else setConfirmation({ row, action, offer });
  }

  async function perform(row: DeconstructionRecord, action: Action) {
    if (working.current) return;
    working.current = true; generation.current++; setBusy(true); setActionError(""); setNotice("");
    try {
      const path = `/deconstruction-records/${encodeURIComponent(row.slug)}`;
      if (action === "stop") {
        const result = await pauseDeconstruction(row.slug);
        if (!result.paused) throw new Error("Stop not acknowledged");
        await load();
        setNotice("已发送停止请求，正在等待任务退出。列表将自动更新，已保存进度会保留。");
      } else if (action === "publication") {
        const result = await fetchJson<PublicationState>(`/deconstructions/${encodeURIComponent(row.slug)}/publication`, { method: "PUT", body: JSON.stringify({ public: true }) });
        setRows(current => current.map(item => item.slug === row.slug ? { ...item, public: result.public,
          publicationLocked: Boolean(result.reward) } : item));
        const messages = ["拆书成果已公开。"];
        for (const [label, reward] of [["完结公开奖励", result.reward], ["首完奖励", result.bounty]] as const) {
          if (reward?.status === "paid") messages.push(`${label} ¥${reward.amountYuan} 已充入中转站余额。`);
          if (reward?.status === "pending") messages.push(`${label} ¥${reward.amountYuan} 待到账，可重试。`);
        }
        if (result.bounty?.status === "taken") messages.push("本书首完奖励已被领取。");
        setNotice(messages.join(""));
      } else if (action === "replay") {
        const message = await replayDeconstructionProfiles(row.slug);
        await load();
        setNotice(message);
      } else {
        const result = await fetchJson<{ ok: boolean }>(action === "delete" ? path : `${path}/${action}`, { method: action === "delete" ? "DELETE" : "POST" });
        if (!result.ok) throw new Error("Change not confirmed");
        setRows(current => current.filter(item => item.slug !== row.slug));
        setNotice(action === "restore" ? "已恢复到全部记录。" : action === "trash" ? "记录已删除，可在「已删除」中恢复。" : "已永久删除这次记录，平台资产与他人引用保留。");
      }
      setConfirmation(null);
    } catch {
      if (action === "delete") await load();
      setActionError(action === "stop" ? "未能停止任务，请稍后重试。记录和进度已保留。" : action === "publication" ? "暂时无法确认公开结果，请重试。" : action === "restore" ? "未能恢复记录，请重试。记录仍在「已删除」中。" : action === "replay" ? "未能开始补档，请稍后重试。已有成果未受影响。" : "未能删除这次记录，请重试。记录仍然保留。");
    } finally { working.current = false; setBusy(false); }
  }

  const visible = rows.filter(row => (tab !== "ready" || completed(row)) && (tab !== "attention" || !completed(row))
    && (!statusFilter || (statusFilter === "paused" ? row.paused : status(row).tone === statusFilter))
    && row.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const cards: LibraryDirectoryCard[] = enabled ? visible.map(row => {
    const state = status(row);
    const hasOutput = completed(row);
    const path = `/deconstruction/${encodeURIComponent(row.slug)}`;
    const href = cloudOrigin ? new URL(path, cloudOrigin).href : path;
    const openCreation = hasOutput && !deleted && !row.deletedAt && !row.deleting
      ? () => setCreation({ book: row, cloudOrigin }) : undefined;
    const description = row.deleting ? "正在清理这次记录"
      : row.status === "failed" ? (hasOutput ? "最新尝试中断，已有成果可用" : "详情中可查看中断原因")
      : !hasOutput && !row.paused && row.currentMasterName ? `正在由${row.currentMasterName}处理` : null;
    const progress = row.bookChapters != null
      ? (row.scopeChapters != null && !hasOutput ? `已分析 ${row.scopeChapters} / ${row.bookChapters} 章` : `${row.bookChapters} 章`)
      : (hasOutput ? "拆书成果" : "拆书进度");
    const actionLabel = openCreation ? "用这本书创作" : hasOutput ? "查看成果" : "查看进度";
    return { updatedAt: row.updatedAt, node: <LibraryWorkRow key={`deconstruction:${row.slug}`} workKind="deconstruction" title={row.title} href={href} coverUrl={row.coverUrl}
      onOpen={openCreation}
      coverLabel={`${row.title} · ${actionLabel}`}
      status={{ kind: hasOutput ? "completed" : state.tone === "attention" ? "error" : state.tone, label: state.label }}
      metadata={description}
      progress={{ label: progress, percent: hasOutput ? undefined : Math.max(0, Math.min(100, row.percent)) }}
      selection={batch && <LibraryWorkSelection item={{ id: row.slug, title: row.title }} selected={selected}
        disabled={!row.canManage || row.deleting || running(row)} onSelect={setSelected} />}
      actions={<>
        {openCreation ? <button type="button" className="library-open-action" onClick={openCreation}>{actionLabel}<ChevronRight size={14} /></button>
          : <Link to={href}>{actionLabel}<ChevronRight size={14} /></Link>}
        {cloudOrigin ? <CloudLibraryWorkMenu title={row.title} kind="deconstruction" origin={cloudOrigin} deleted={deleted}
          view={{ label: hasOutput ? "查看云端成果" : "查看云端进度", to: href }}
          actions={openCreation ? [{ label: "用这本书创作", icon: <Sparkles size={16} />, run: openCreation }] : undefined} />
          : librarySource !== "cloud" && row.canManage && <IconButton className="lib-menu-trigger" aria-label={`${row.title}更多操作`}
          aria-haspopup="menu" aria-expanded={menu?.row.slug === row.slug} disabled={busy || (row.deleting && hasOutput)}
          onClick={event => setMenu(menu?.row.slug === row.slug ? null : { row, anchor: event.currentTarget })}><MoreHorizontal size={18} /></IconButton>}
      </>} /> };
  }) : [];
  const bulkButton = !deleted && librarySource !== "cloud" && <Button size="sm" variant="ghost" disabled={loading || busy || !visible.length}
    onClick={() => { setBatch(!batch); setSelected(new Set()); setMenu(null); }}>批量管理</Button>;
  const bulkControls = batch && <LibraryBatchDelete permanent={false} items={visible.filter(row => row.canManage && !row.deleting && !running(row)).map(row => ({ id: row.slug, title: row.title }))} selected={selected} onSelect={setSelected} onExit={() => { setBatch(false); setSelected(new Set()); }} remove={async id => {
      generation.current++;
      const result = await fetchJson<{ ok: boolean }>(`/deconstruction-records/${encodeURIComponent(id)}/trash`, { method: "POST" });
      if (!result.ok) throw new Error("Change not confirmed");
      setRows(current => current.filter(row => row.slug !== id));
    }} />;
  const notices = <>
    {notice && <p className="dcr-notice" role="status">{notice}</p>}
    {actionError && !confirmation && <p className="dcr-error" role="alert">{actionError}</p>}
  </>;
  const dialogs = <>
    {menu && <RecordMenu key={menu.row.slug} row={menu.row} anchor={menu.anchor} onClose={() => setMenu(null)} onChoose={choose}
      onCreate={() => { menu.anchor.focus(); setMenu(null); setCreation({ book: menu.row }); }}
      onDownload={() => { setMenu(null); setDownloadRow(menu.row); }}
      onView={() => { setMenu(null); navigate(`/deconstruction/${encodeURIComponent(menu.row.slug)}`); }} />}
    {creation && <DeconstructionBookCreationDialog {...creation} onClose={() => setCreation(null)} />}
    {downloadRow && <LibraryDownloadDialog kind="deconstruction" id={downloadRow.slug} title={downloadRow.title} onClose={() => setDownloadRow(null)} />}
    {shareRow && <Suspense fallback={<p role="status">正在读取分享…</p>}><DeconShareDialog slug={shareRow.slug} title={shareRow.title} open onClose={() => setShareRow(null)} /></Suspense>}
    {confirmation && <RecordConfirmation {...confirmation} busy={busy} error={actionError} returnFocus={returnFocus.current} onClose={() => { if (!busy) { setConfirmation(null); setActionError(""); } }} onConfirm={() => void perform(confirmation.row, confirmation.action)} />}
  </>;
  return {
    cards, bulkButton, bulkControls, notices, dialogs, load, tab, setStandaloneTab, search, setSearch,
    query, busy, deleted, loading: enabled && loading, error: enabled ? error : "",
    runningCount: rows.filter(running).length,
  };
}

export function DeconstructionRecordList({ embedded = false, librarySource, ...options }: DeconstructionLibraryOptions) {
  const { cards, bulkButton, bulkControls, notices, dialogs, load, tab, setStandaloneTab, search, setSearch,
    query, busy, deleted, loading, error, runningCount } = useDeconstructionLibrary({ ...options, embedded, librarySource });
  return <section className="dcr" aria-label="我的拆书">
    {!embedded && <header className="dcr-heading"><div><h1>我的拆书</h1><p>读懂一本书，留下一套写法。</p></div><Link to="/create?intent=deconstruct" className={buttonClass({ variant: "primary" })}><Plus size={16} />去拆书</Link></header>}
    {!embedded && <div className="dcr-toolbar">
      <div className="dcr-tabs" role="tablist" aria-label="拆书记录分类">
        {DECONSTRUCTION_RECORD_FILTERS.map(([key, label]) => <Button key={key} variant="ghost" role="tab" aria-selected={tab === key} aria-controls="deconstruction-records" disabled={busy} onClick={() => setStandaloneTab(key)}>{label}</Button>)}
      </div>
      {!embedded && <label className="dcr-search"><Search size={16} /><input aria-label="搜索书名" placeholder="搜索书名" value={search} onChange={event => { setSearch(event.target.value); }} /></label>}
    </div>}
    <LibraryResultsToolbar count={cards.length}>{bulkButton}</LibraryResultsToolbar>
    {bulkControls}
    {notices}
    {error && <div className="dcr-error" role="alert">{error}<Button size="sm" variant="ghost" onClick={() => void load()}>重试</Button></div>}
    {loading ? <div className="lib-empty"><Loader2 className="spin" size={20} />正在读取拆书记录…</div> :
      <section className="lib-grid" id="deconstruction-records" aria-label="拆书记录">{cards.map(card => card.node)}</section>}
    {!loading && !cards.length && !error && <section className="lib-empty"><BookOpen size={24} /><p>{query ? "没有找到这本书" : deleted ? "没有已删除的记录" : "这里暂时没有拆书记录"}</p>
      {tab === "all" && !query && librarySource !== "cloud" && <Link to="/create?intent=deconstruct" className={buttonClass({ variant: "primary" })}>去拆书</Link>}</section>}
    {!embedded && <p className="dcr-note">{deleted ? "这里的个人记录可恢复；公开成果保持原状态。" : "删除记录可恢复；永久删除只处理所选任务，平台已沉淀资产和他人引用保留。"}{runningCount > 0 && !deleted ? ` ${runningCount} 本正在处理，刷新浏览器查看最新进度。` : ""}</p>}
    {dialogs}
  </section>;
}

function RecordMenu({ row: record, anchor, onClose, onChoose, onCreate, onDownload, onView }: {
  row: DeconstructionRecord; anchor: HTMLButtonElement; onClose: () => void;
  onChoose: (row: DeconstructionRecord, action: Action, offer?: PublicationOffer) => void;
  onCreate: () => void; onDownload: () => void; onView: () => void;
}) {
  const [row, setRow] = useState<DeconstructionRecord | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [offer, setOffer] = useState<PublicationOffer>();
  const pending = useRef<Promise<Partial<DeconstructionRecord>> | null>(null);
  useEffect(() => {
    let active = true;
    setRow(null); setError(false);
    const request = pending.current ??= fetchJson<Partial<DeconstructionRecord>>(`/deconstruction-records/${encodeURIComponent(record.slug)}`, { cache: "no-store" });
    request.then(facts => { if (active) setRow({ ...record, ...facts }); })
      .catch(() => { if (active) setError(true); })
      .finally(() => { if (pending.current === request) pending.current = null; });
    return () => { active = false; };
  }, [record, attempt]);
  const canPublish = Boolean(row && completed(row) && row.canPublish && !row.public && !row.deletedAt && !row.deleting);
  const hasOutput = Boolean(row && (completed(row) || (row.scopeChapters ?? 0) > 0));
  useEffect(() => {
    if (!canPublish) return;
    const controller = new AbortController();
    fetchJson<PublicationState>(`/deconstructions/${encodeURIComponent(record.slug)}/publication`, { cache: "no-store", signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setOffer(value); })
      .catch(() => {});
    return () => controller.abort();
  }, [canPublish, record.slug]);
  const availableReward = offer?.reward?.status === "eligible" ? offer.reward : offer?.bounty?.status === "eligible" ? offer.bounty : undefined;
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  useLayoutEffect(() => {
    const rect = anchor.getBoundingClientRect();
    const height = ref.current?.offsetHeight ?? 0;
    setPosition({ left: Math.max(8, Math.min(rect.right - 248, window.innerWidth - 256)), top: Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - height - 8)) });
    ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [anchor, row, error]);
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node) && !anchor.contains(event.target as Node)) onClose(); };
    document.addEventListener("pointerdown", outside); window.addEventListener("resize", onClose); window.addEventListener("scroll", onClose, true);
    return () => { document.removeEventListener("pointerdown", outside); window.removeEventListener("resize", onClose); window.removeEventListener("scroll", onClose, true); };
  }, [anchor, onClose]);
  return createPortal(<div ref={ref} className="dcr-menu" role="menu" aria-label={`${record.title}操作`} style={position} onKeyDown={event => {
    const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      items[event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    }
    if (event.key === "Escape" || event.key === "Tab") { event.preventDefault(); onClose(); anchor.focus(); }
  }}>
    {!row ? <div role="status">{error ? <>无法读取操作信息。<Button onClick={() => setAttempt(n => n + 1)}>重试</Button></> : "正在读取操作信息…"}</div> : <>
    <div className="dcr-menu-label">{completed(row) ? "已完成成果" : "管理这次任务"}</div>
    {row.deleting ? !completed(row) && <Button variant="ghost" className="dcr-danger" role="menuitem" onClick={() => onChoose(row, "delete")}><Trash2 size={16} />重试永久删除</Button> : row.deletedAt ? <Button variant="ghost" role="menuitem" onClick={() => onChoose(row, "restore")}><RotateCcw size={16} />恢复到列表</Button> : running(row) ? <>
      <Button variant="ghost" role="menuitem" onClick={() => onChoose(row, "stop")}><Pause size={16} />停止任务</Button>
      {hasOutput && <Button variant="ghost" role="menuitem" onClick={onDownload}><Download size={16} />下载</Button>}
    </> : <>
      {completed(row) && <>
        <Button variant="ghost" role="menuitem" onClick={onCreate}><Sparkles size={16} />用这本书创作</Button>
        <Button variant="ghost" role="menuitem" onClick={onView}><BookOpen size={16} />查看成果</Button>
      </>}
      {hasOutput && <Button variant="ghost" role="menuitem" onClick={onDownload}><Download size={16} />下载</Button>}
      {canPublish && <Button variant="ghost" className={availableReward ? "dcr-menu-reward" : undefined} role="menuitem" onClick={() => onChoose(row, "publication", offer)}>
        {availableReward ? <Gift size={16} /> : <Globe size={16} />}{availableReward ? <>公开领取奖励 <strong>¥{availableReward.amountYuan}</strong></> : "公开拆书成果"}
      </Button>}
      {completed(row) && !row.templateOnly && <Button variant="ghost" role="menuitem" onClick={() => onChoose(row, "share")}><Share2 size={16} />分享（链接 + 海报）</Button>}
      {completed(row) && !row.templateOnly && !row.publicationLocked && <Button variant="ghost" role="menuitem" onClick={() => onChoose(row, "replay")}><RotateCcw size={16} />补档案（重跑关系与档案）</Button>}
      <Button variant="ghost" role="menuitem" onClick={() => onChoose(row, "trash")}><Archive size={16} />删除记录（可恢复）</Button>
    </>}
    {!row.deleting && !completed(row) && !running(row) && row.canDeletePermanently && <Button variant="ghost" className="dcr-danger" role="menuitem" onClick={() => onChoose(row, "delete")}><Trash2 size={16} />永久删除记录</Button>}
    </>}
  </div>, document.body);
}

function RecordConfirmation({ row, action, offer, busy, error, returnFocus, onClose, onConfirm }: { row: DeconstructionRecord; action: Action; offer?: PublicationOffer; busy: boolean; error: string; returnFocus: HTMLButtonElement | null; onClose: () => void; onConfirm: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal(); ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => { if (returnFocus?.isConnected) returnFocus.focus(); else document.querySelector<HTMLButtonElement>('.dcr-tabs [aria-selected="true"]')?.focus(); };
  }, [returnFocus]);
  const reward = action === "publication" && offer?.reward?.status === "eligible" ? offer.reward.amountYuan : undefined;
  const bounty = action === "publication" && offer?.bounty?.status === "eligible" ? offer.bounty.amountYuan : undefined;
  const title = action === "delete" ? "永久删除这次拆书？" : action === "trash" ? "删除记录？" : action === "stop" ? "停止这次拆书？" : action === "replay" ? "补这次档案？" : reward || bounty ? "公开并领取奖励？" : "公开拆书成果？";
  const label = action === "delete" ? "永久删除" : action === "trash" ? "删除记录" : action === "stop" ? "确认停止" : action === "replay" ? "开始补档" : "确认公开";
  const copy = action === "delete" ? "删除这次个人任务记录和仅供它使用的原文副本。其他拆书记录不受影响，删除后不可恢复。" : action === "trash" ? `这条个人记录会放入「已删除」，可随时恢复。${completed(row) ? "已完成成果与报告公开状态保持不变。" : "当前已保存的拆书进度会保留。"}` : action === "stop" ? "已产出的内容会保存。任务确认停止并退出后，可以继续处理或删除这次记录。" : action === "replay" ? "重跑关系抽取、角色档案与验收，补全之前缺失的档案信息。已有章纲和实体全部保留，补档会消耗你的模型额度。" : "拆书成果公开后，其他用户可按平台定价使用，且无法撤回为私密。原书全文、上传附件和私人对话仍仅自己可见。";
  return createPortal(<dialog ref={ref} className="dcr-dialog" aria-labelledby="dcr-confirm-title" aria-describedby="dcr-confirm-copy" onCancel={event => { event.preventDefault(); onClose(); }}>
    <h2 id="dcr-confirm-title">{title}</h2>
    <div className="dcr-dialog-book"><strong>{row.title}</strong><span>当前所选记录 · {row.slug}</span></div>
    <p id="dcr-confirm-copy">{copy}</p>
    {reward && <p className="dcr-dialog-reward"><Gift size={16} />完结公开可获 <strong>¥{reward}</strong> 中转站余额。公开成果将锁定。</p>}
    {bounty && <p className="dcr-dialog-reward"><Gift size={16} />首个符合条件并公开的用户另获 <strong>¥{bounty}</strong> 中转站余额。</p>}
    {action === "delete" && <p className="dcr-retain"><ShieldCheck size={16} />已沉淀到平台的设定、写法等资产及他人引用会保留。</p>}
    {error && <p className="dcr-error" role="alert">{error}</p>}
    <div className="dcr-dialog-footer"><Button disabled={busy} onClick={onClose}>取消</Button><Button variant={action === "delete" ? "danger" : "primary"} disabled={busy} onClick={onConfirm}>{busy ? <><Loader2 className="spin" size={16} />正在处理…</> : label}</Button></div>
  </dialog>, document.body);
}
