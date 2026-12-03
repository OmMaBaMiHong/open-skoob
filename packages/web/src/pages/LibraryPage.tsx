/**
 * LibraryPage —— 作品库（书架）
 *
 * 顶部导航一直有「作品库」这个链接，但路由表里没有它，点了会被 `*`
 * 兜底重定向回创作页 —— 也就是说用户建完书就再也找不到自己的书了。
 * 这一页补上：列出所有作品 + 继续创作 + 查看 + 导出下载。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, useSearchParams } from "react-router-dom";
import {
  Loader2, AlertCircle, BookOpen, Search,
  Share2, Sparkles, RefreshCw, ChevronRight, Globe, Trash2,
  Users, Download,
} from "lucide-react";
import {
  fetchBookDirectory, deleteBook,
  deleteShortStory,
  type BookSummary, type BookStatus, type ShortStoryStatus, type LibrarySource,
} from "../lib/api";
import {
  CREATION_LOOP_STEP_TYPES, CREATION_STEP_LABELS_ZH,
  CREATION_MODE_META, routeForMode,
} from "../types/creation-loop";
import "../styles/covers.css";
import { useI18n } from "../i18n";
import { LibraryWorkRow } from "../components/LibraryWorkRow";
import { LibraryResultsToolbar } from "../components/LibraryResultsToolbar";
import { CloudLibraryWorkMenu, LibraryWorkMenu, type LibraryWorkAction } from "../components/LibraryWorkMenu";
import { LibraryWorkShareDialog } from "../components/LibraryWorkShareDialog";
import { LibraryWorkPublishDialog } from "../components/LibraryWorkPublishDialog";
import { LibraryDownloadDialog } from "../components/LibraryDownloadDialog";
import { useFeatureAllowed } from "../hooks/use-features";
import { BookShareDialog } from "../components/BookShareDialog";
import { CoCreateDialog } from "../components/CoCreateDialog";
import { IconButton } from "../components/ui/IconButton";
import { Button } from "../components/ui/Button";
import { LibraryBatchDelete, LibraryWorkSelection } from "../components/LibraryBatchDelete";
import { DECONSTRUCTION_RECORD_FILTERS, DeconstructionRecordList, useDeconstructionLibrary } from "../components/DeconstructionRecordList";
import { BookStorageBadge } from "../components/BookSyncStatus";
import { useUiShell } from "../lib/ui-shell";
import { newestLibraryCards, type LibraryDirectoryCard } from "../lib/library-directory";
import "../styles/library.css";

/** 状态展示走 i18n（library.status.*），这里只存词条 key。 */
const STATUS_LABEL_KEY: Readonly<Record<BookStatus, string>> = {
  incubating: "library.status.incubating",
  outlining: "library.status.outlining",
  active: "library.status.active",
  paused: "library.status.paused",
  completed: "library.status.completed",
  dropped: "library.status.dropped",
};

/** 短篇的状态标签（不走长篇的 i18n 词条——两边状态名不同）。 */
const SHORT_STATUS_LABEL: Readonly<Record<ShortStoryStatus, string>> = {
  generating: "生成中",
  failed: "生成失败",
  succeeded: "已完成",
};

const DECONSTRUCTION_ALL_STATUS: Partial<Record<string, "ready" | "paused" | "running" | "attention">> = {
  completed: "ready", paused: "paused", active: "running", error: "attention", failed: "attention",
};

function visibleBookStatus(book: BookSummary): string {
  const loop = book.creationLoop;
  if (loop?.loopId && (loop.status === "awaiting_review" || loop.status === "error")) return loop.status;
  return book.kind === "short" && book.status === "succeeded" ? "completed" : book.status;
}

export function LibraryPage({ initialTab = "works" }: { initialTab?: "works" | "deconstruction" }) {
  const { t } = useI18n();
  const shell = useUiShell();
  const [params,setParams] = useSearchParams();
  const [refresh,setRefresh]=useState(0);
  const localLibrary = shell === "desktop" || import.meta.env.DEV
    || (typeof window !== "undefined" && ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname));
  const source: LibrarySource | undefined = localLibrary ? (params.get("source") === "cloud" ? "cloud" : "local") : undefined;
  const tab = params.get("tab") === "deconstruction" ? "deconstruction" : initialTab;
  const kind=["long","short"].includes(params.get("kind")??"")?params.get("kind")!:"all";
  const q=params.get("q")??"";
  const longStatuses: ReadonlyArray<readonly [string, string]> = [
    ["awaiting_review", t("library.loop_pending")], ["error", t("library.loop_error")],
    ...Object.entries(STATUS_LABEL_KEY).map(([value, label]) => [value, t(label)] as const),
  ];
  const shortStatuses = [["generating", SHORT_STATUS_LABEL.generating], ["failed", SHORT_STATUS_LABEL.failed]] as const;
  const statusOptions = kind === "short" ? [...shortStatuses, ["completed", SHORT_STATUS_LABEL.succeeded] as const]
    : kind === "long" ? longStatuses : [...longStatuses, ...shortStatuses];
  const requestedStatus = params.get("status");
  const status = statusOptions.some(([value]) => value === requestedStatus) ? requestedStatus! : "";
  const update=(key:string,value:string)=>{const next=new URLSearchParams(params);if(value)next.set(key,value);else next.delete(key);setParams(next,{replace:true});};
  const categoryHref = (value: string) => {
    const next = new URLSearchParams();
    if (value === "deconstruction") next.set("tab", value);
    else if (value !== "all") next.set("kind", value);
    if (q) next.set("q", q);
    if (source === "cloud") next.set("source", source);
    if (params.get("previewShell") === "desktop") next.set("previewShell", "desktop");
    return `/library${next.size ? `?${next}` : ""}`;
  };
  const statusSelect = (value: string, options: ReadonlyArray<readonly [string, string]>, onChange: (value: string) => void, disabled = false) =>
    <select className="library-filter" aria-label={t("library.task_status")} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
      <option value="">{t("library.all_statuses")}</option>
      {options.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select>;
  const renderControls = (statusControl: ReactNode) => <div className="library-controls">
    <section className="library-leading-controls">
      {source && <section className="library-source-switch" role="group" aria-label={t("library.source")}>
        {(["local", "cloud"] as const).map(value => <Button key={value} variant="ghost" size="sm"
          aria-pressed={source === value} onClick={() => update("source", value === "cloud" ? value : "")}>
          {t(`library.source_${value}`)}
        </Button>)}
      </section>}
      <nav className="library-categories" aria-label={t("library.categories")}>
      {(["all","long","short"] as const).map(value=><Link key={value} to={categoryHref(value)} className={tab==="works"&&kind===value?"is-active":""} aria-current={tab==="works"&&kind===value?"page":undefined}>{t(`library.${value}`)}</Link>)}
      <Link to={categoryHref("deconstruction")} className={tab === "deconstruction" ? "is-active" : ""} aria-current={tab === "deconstruction" ? "page" : undefined}>{t("library.deconstructions")}</Link>
      </nav>
    </section>
      <div className="library-search"><div className="page-search"><Search size={16}/><input aria-label={t("library.search_placeholder")} value={q} onChange={event=>update("q",event.target.value)} placeholder={t("library.search_placeholder")}/></div>
        {statusControl}
        <IconButton className="library-refresh" aria-label={t("common.refresh")} title={t("common.refresh")} onClick={()=>setRefresh(value=>value+1)}><RefreshCw size={16}/></IconButton>
      </div>
    </div>;
  const deconstructionFilter = DECONSTRUCTION_RECORD_FILTERS.find(([value]) => value === params.get("status"))?.[0] ?? "all";
  return <div className="library-shell">
    {tab === "deconstruction" ? <>
      {renderControls(statusSelect(deconstructionFilter === "all" ? "" : deconstructionFilter,
        DECONSTRUCTION_RECORD_FILTERS.slice(1), next => update("status", next)))}
      <DeconstructionRecordList embedded key={source} librarySource={source} refresh={refresh} filter={deconstructionFilter} />
    </>
      : <>
        {renderControls(statusSelect(status, statusOptions, value => update("status", value)))}
        {kind === "all" ? <AllWorksList key={source} q={q} status={status} refresh={refresh} librarySource={source} />
          : <WorksList key={source} kind={kind} q={q} status={status} refresh={refresh} librarySource={source} />}
      </>}
  </div>;
}

interface WorkListFilters {
  q: string; status: string; refresh: number; librarySource?: LibrarySource;
}

function useBooksLibrary({kind,q,status,refresh,librarySource}: WorkListFilters & { kind: string }) {
  const isClient = useUiShell() === "desktop";
  const { t } = useI18n();
  const [books, setBooks] = useState<ReadonlyArray<BookSummary>>([]);
  const [cloudOrigin, setCloudOrigin] = useState<string>();
  const [shareBook, setShareBook] = useState<BookSummary | null>(null);
  const [publishBook, setPublishBook] = useState<BookSummary | null>(null);
  const [coCreateBook, setCoCreateBook] = useState<{ id: string; title: string } | null>(null);
  const [downloadBook, setDownloadBook] = useState<BookSummary | null>(null);
  const exportAllowed = useFeatureAllowed("novel.export");
  const [deleteTarget, setDeleteTarget] = useState<BookSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [notice, setNotice] = useState("");
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [batch, setBatch] = useState(false);
  const [selected, setSelected] = useState(new Set<string>());
  const request = useRef(0);
  /*
   * 导出（TXT/Markdown/EPUB）与「换成引导/剧场模式」搬去了详情页。
   *
   * 它们是**写完之后偶尔用一次**的操作，摆在列表里每本书都要占三四个按钮，
   * 把真正要看的进度挤到中间；而且窄屏上每个按钮的字都会折行。
   */

  const load = useCallback(async () => {
    const version = ++request.current;
    setError(null); setLoading(true);
    try {
      const directory = await fetchBookDirectory(librarySource);
      if (request.current !== version) return;
      setBooks(directory.books);
      setCloudOrigin(directory.cloudOrigin);
      setNotice(directory.cloudStatus === "unavailable" ? "云端资产暂时无法连接，可重试；本地作品仍可使用。" : "");
      setSelected(new Set());
    } catch (e) {
      if (request.current === version) setError(e instanceof Error ? e.message : "读取作品库失败");
    } finally {
      if (request.current === version) setLoading(false);
    }
  }, [librarySource]);

  useEffect(() => { void load(); return () => { request.current++; }; }, [load,refresh]);
  useEffect(()=>{setSelected(new Set());},[kind,q,status]);

  const remove = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError("");
    try {
      // 短篇走自己的删除（PG 行 + 后台执行中断），不进长篇的删除确认链。
      if (deleteTarget.kind === "short") {
        await deleteShortStory(Number(deleteTarget.id));
        setBooks(previous => previous.filter(book => book.id !== deleteTarget.id));
        setDeleteTarget(null);
        return;
      }
      const result = await deleteBook(deleteTarget.id);
      if (result.pending) setNotice(result.message ?? "已发起全员确认，全体写作者同意后才会删除。");
      else setBooks(previous => previous.filter(book => book.id !== deleteTarget.id));
      setDeleteTarget(null);
    } catch (e) {
      const message = e instanceof Error ? e.message : "";
      setDeleteError(message.includes("作品正在生成") ? "作品正在生成，请先暂停并等待任务退出，再重试删除。" : "作品删除尚未完成，请重试；仍无法删除时请联系支持。");
    } finally { setDeleting(false); }
  };

  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return books.filter(b=>(kind!=="short"||b.kind==="short")&&(kind!=="long"||b.kind!=="short")
      &&(!status||visibleBookStatus(b)===status)
      &&(!kw||b.title.toLowerCase().includes(kw)||(b.genre??"").toLowerCase().includes(kw)));
  }, [books,q,kind,status]);

  /** 六步走到哪了（只有 simulate 档有编排）。 */
  const loopProgress = (b: BookSummary): { done: number; label: string } | null => {
    const st = b.creationLoop?.status;
    if (!b.creationLoop?.loopId) return null;
    if (st === "error") return { done: 0, label: t("library.loop_error") };
    return { done: 0, label: st === "awaiting_review" ? t("library.loop_pending") : st === "done" ? t("library.loop_done") : t("library.loop_running") };
  };

  const cards: LibraryDirectoryCard[] = filtered.map(b => {
    const prog = loopProgress(b);
    const attention = b.creationLoop?.status === "error" || b.creationLoop?.status === "awaiting_review";
    const target = b.targetChapters ?? 0;
    const written = b.chaptersWritten ?? 0;
    const pct = target > 0 ? Math.min(100, Math.round((written / target) * 100)) : 0;
    // 短篇与长篇同列不同路：短篇点进阅读页，没有工作台/封面编辑/共创。
    const shortRow = b.kind === "short";
    const cloud = b.resourceOrigin === "cloud";
    const href = shortRow ? `/short/${encodeURIComponent(b.id)}` : cloud || b.cloudBookId ? `/library/${encodeURIComponent(b.cloudBookId ? `cloud:${b.cloudBookId}` : b.id)}/open` : routeForMode(b.creationMode ?? "guided", b.id);
    const actions: LibraryWorkAction[] = [];
    const owner = !b.role || b.role === "owner";
    if (!cloud && (shortRow || owner)) {
      actions.push({ label: "分享", icon: <Share2 size={15} />, run: () => setShareBook(b) });
    }
    if (!cloud && (shortRow || owner || b.role === "co_creator")) {
      actions.push({ label: "公开为模板", icon: <Globe size={15} />, run: () => setPublishBook(b), publication: { kind: shortRow ? "short" : "long", id: b.id } });
    }
    if (!cloud && !shortRow) {
      actions.push(
        { label: "生成封面", to: `/library/${encodeURIComponent(b.id)}?tab=cover` },
        { label: "共创与成员", icon: <Users size={15} />, run: () => setCoCreateBook(b) },
      );
    }
    if (!cloud && (shortRow || exportAllowed)) {
      actions.push({ label: "下载", icon: <Download size={15} />, run: () => setDownloadBook(b) });
    }
    if (!cloud && (shortRow || owner)) {
      actions.push({ label: shortRow ? "删除短篇" : "永久删除作品", icon: <Trash2 size={15} />, danger: true, run: trigger => {
        returnFocus.current = trigger;
        setDeleteError("");
        setNotice("");
        setDeleteTarget(b);
      } });
    }
    const workKind = shortRow ? "short" : "long";
    const cloudDetail = cloud && cloudOrigin
      ? new URL(`/${shortRow ? "short" : "library"}/${encodeURIComponent(b.id.replace(/^cloud:/u, ""))}`, cloudOrigin).href : null;
    return { updatedAt: b.updatedAt, node: <LibraryWorkRow key={`${workKind}:${b.id}`} workKind={workKind} href={href} title={b.title} coverUrl={b.coverUrl} coverGenre={b.genre}
        coverLabel={shortRow ? `${b.title} · 阅读` : `${b.title} · ${t("nav.covers")}`}
        coverHint={!b.coverUrl && !shortRow && !cloud ? "生成封面" : undefined}
        selection={batch && <LibraryWorkSelection item={b} selected={selected} onSelect={setSelected}
          disabled={cloud || shortRow || !owner} />}
        status={{kind: (attention ? b.creationLoop?.status : b.status) ?? "", label: attention && prog ? prog.label : shortRow ? SHORT_STATUS_LABEL[b.status as ShortStoryStatus] : t(STATUS_LABEL_KEY[b.status as BookStatus])}}
        metadata={<>
            {(cloud || b.storageState || isClient) && <BookStorageBadge state={cloud?"cloud-only":b.storageState ?? "local-only"} pending={b.syncPending} error={b.syncError} />}
            {!shortRow && <>
                {b.genre && <span title={b.genre}>{b.genre}</span>}
                {b.creationMode
                  ? <span>{CREATION_MODE_META[b.creationMode].icon} {CREATION_MODE_META[b.creationMode].label}</span>
                  : <span className="is-unknown" title="这本书建于「记录创作模式」之前，无从得知">未标记</span>}
                {b.creationLoop?.strategy === "simulate" && <span><Globe size={11} style={{ verticalAlign: "-1px" }} /> 模拟引擎</span>}
                {b.role && b.role !== "owner" && <span title="多人共创：这本书由全体共创者共同拥有"><Users size={12} /> {b.role === "co_creator" ? "共创" : "围观"}</span>}
              </>}
        </>}
        progress={{percent: shortRow ? (b.status === "succeeded" ? 100 : 0) : pct, label: shortRow
                ? b.status === "generating" ? `${target} 章生成中` : b.status === "failed" ? "生成失败，可删除后重试" : `${target} 章 · 完整成篇`
                : `${written} / ${target || "?"} 章${prog ? ` · ${prog.label}` : ""}`}}
        actions={<>
          <Link to={href}>{shortRow ? "阅读" : cloud ? "在本地继续" : "继续创作"} <ChevronRight size={14} /></Link>
          {!batch && (cloudDetail && cloudOrigin
            ? <CloudLibraryWorkMenu title={b.title} kind={workKind} origin={cloudOrigin}
                view={{ label: shortRow ? "在云端阅读" : "查看云端作品", to: cloudDetail }} />
            : actions.length > 0 && <LibraryWorkMenu title={b.title} actions={actions} />)}
        </>}
      /> };
  });
  const bulkButton = librarySource !== "cloud" && <Button size="sm" variant="ghost" disabled={loading || !cards.length}
    onClick={() => { setBatch(!batch); setSelected(new Set()); }}>批量管理</Button>;
  const bulkControls = batch && !loading && <LibraryBatchDelete permanent items={filtered.filter(book => book.resourceOrigin !== "cloud" && book.kind !== "short" && (!book.role || book.role === "owner")).map(book => ({ id: book.id, title: book.title }))} selected={selected} onSelect={setSelected} onExit={() => { setBatch(false); setSelected(new Set()); }} remove={async id => {
        const result = await deleteBook(id);
        if (result.pending) return result.message ?? "已发起全员确认，全体写作者同意后才会删除。";
        setBooks(current => current.filter(book => book.id !== id));
      }} />;
  const dialogs = <>
      {shareBook && (shareBook.kind === "short"
        ? <LibraryWorkShareDialog kind="short" id={shareBook.id} title={shareBook.title} onClose={() => setShareBook(null)} />
        : <BookShareDialog bookId={shareBook.id} title={shareBook.title} open onClose={() => setShareBook(null)} />)}
      {publishBook && <LibraryWorkPublishDialog kind={publishBook.kind === "short" ? "short" : "long"}
        id={publishBook.id} title={publishBook.title} onClose={() => setPublishBook(null)} />}
      {coCreateBook && <CoCreateDialog bookId={coCreateBook.id} title={coCreateBook.title} open onClose={() => setCoCreateBook(null)} onLeft={() => window.location.reload()} />}
      {downloadBook && <LibraryDownloadDialog kind={downloadBook.kind === "short" ? "short" : "long"}
        id={downloadBook.id} title={downloadBook.title}
        hasContent={downloadBook.kind === "short" ? downloadBook.status === "succeeded" : (downloadBook.chaptersWritten ?? 0) > 0}
        onClose={() => setDownloadBook(null)} />}
      {deleteTarget && <WorkDeleteConfirmation book={deleteTarget} busy={deleting} error={deleteError} returnFocus={returnFocus.current}
        onClose={() => { if (!deleting) setDeleteTarget(null); }} onConfirm={() => void remove()} />}
  </>;
  return { cards, loading, error, notice, load, dialogs, bulkButton, bulkControls, emptyShelf: books.length === 0 };
}

function WorksList({kind,q,status,refresh,librarySource}: WorkListFilters & { kind: string }) {
  const { t } = useI18n();
  const { cards, loading, error, notice, load, dialogs, bulkButton, bulkControls, emptyShelf } =
    useBooksLibrary({ kind, q, status, refresh, librarySource });
  return <div className="page library-novels">
    <LibraryResultsToolbar count={cards.length}>{bulkButton}</LibraryResultsToolbar>
    {bulkControls}
    <main className="page-body lib-content">
      {error && <div className="lib-error" role="alert"><AlertCircle size={14} /> {error}<Button size="sm" variant="ghost" onClick={() => void load()}>重试</Button></div>}
      {notice && <p role="status">{notice}</p>}
        {loading ? (
          <div className="lib-grid">
            {Array.from({ length: 4 }, (_, i) => <div key={i} className="lib-card lib-card--sk" />)}
          </div>
        ) : cards.length === 0 && !error ? (
          <div className="lib-empty">
            <BookOpen size={34} />
            <div className="lib-empty-t">{emptyShelf ? t("library.no_books") : t("library.no_match")}</div>
            {emptyShelf && librarySource !== "cloud" && (
              <>
                <div className="lib-empty-s">{t("library.start_creation")}</div>
                <Link to="/create" className="lib-empty-go"><Sparkles size={14} /> {t("library.go_create")}</Link>
              </>
            )}
          </div>
        ) : (
          <div className="lib-grid">{cards.map(card => card.node)}</div>
        )}
    </main>
    {dialogs}
  </div>;
}

function AllWorksList({ q, status, refresh, librarySource }: WorkListFilters) {
  const { t } = useI18n();
  const books = useBooksLibrary({ kind: "all", q, status, refresh, librarySource });
  const deconstructions = useDeconstructionLibrary({ embedded: true, refresh, librarySource,
    enabled: !status || Boolean(DECONSTRUCTION_ALL_STATUS[status]), statusFilter: DECONSTRUCTION_ALL_STATUS[status] });
  const loading = books.loading || deconstructions.loading;
  const errors = [books.error, deconstructions.error].filter(Boolean);
  const retry = () => {
    if (books.error) void books.load();
    if (deconstructions.error) void deconstructions.load();
  };
  const cards = newestLibraryCards([...books.cards, ...deconstructions.cards]);
  return <section className="library-all-results" aria-busy={loading}>
    <LibraryResultsToolbar count={cards.length}>
      <span className="library-sort-order">
        {loading && <Loader2 size={14} className="spin" aria-hidden="true" />}
        {t("library.recently_updated")}
      </span>
    </LibraryResultsToolbar>
    {errors.length > 0 && <p className="lib-error" role="alert">
      <span>{errors.length === 1 ? errors[0] : t("library.partial_error")}</span>
      <Button size="sm" variant="ghost" onClick={retry}>重试</Button>
    </p>}
    {books.notice && <p role="status">{books.notice}</p>}
    {deconstructions.notices}
    <section className="lib-grid library-all-grid" aria-label={t("library.works")}>
      {loading && !cards.length ? Array.from({ length: 4 }, (_, i) => <section key={i} className="lib-card lib-card--sk" />) : cards}
    </section>
    {!loading && !cards.length && !errors.length && <p className="lib-empty">{q.trim() || status ? t("library.no_match") : t("library.no_books")}</p>}
    {books.dialogs}
    {deconstructions.dialogs}
  </section>;
}

function WorkDeleteConfirmation({ book, busy, error, returnFocus, onClose, onConfirm }: {
  book: BookSummary; busy: boolean; error: string; returnFocus: HTMLButtonElement | null; onClose: () => void; onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    dialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => {
      if (returnFocus?.isConnected) returnFocus.focus();
      else document.querySelector<HTMLButtonElement>(".page-refresh")?.focus();
    };
  }, [returnFocus]);
  return createPortal(<dialog ref={dialog} className="dcr-dialog work-delete-dialog" aria-labelledby="work-delete-title" aria-describedby="work-delete-copy"
    aria-busy={busy} onCancel={event => { event.preventDefault(); onClose(); }}>
    <h2 id="work-delete-title">永久删除这部作品？</h2>
    <div className="dcr-dialog-book"><strong>{book.title}</strong></div>
    <p id="work-delete-copy">将删除这部作品的正文、设定、章节目录、创作任务、专属图谱和数据库记录，删除后不可恢复。参考的拆书母本、原文和共享模板会保留。共创作品需全体写作者同意后执行。</p>
    {error && <p className="dcr-error" role="alert">{error}</p>}
    <div className="dcr-dialog-footer"><Button disabled={busy} onClick={onClose}>取消</Button><Button variant="danger" disabled={busy} onClick={onConfirm}>
      {busy ? <><Loader2 className="spin" size={16} />正在删除…</> : "永久删除"}
    </Button></div>
  </dialog>, document.body);
}

/** 六步进度条上用到的步骤名，导出给详情页复用。 */
export const LIBRARY_STEP_LABELS = CREATION_LOOP_STEP_TYPES.map(
  (t) => CREATION_STEP_LABELS_ZH[t],
);
