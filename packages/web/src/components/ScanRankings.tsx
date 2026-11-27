import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { BookOpen, ChevronLeft, ChevronRight, ExternalLink, Eye, RefreshCw, X } from "lucide-react";
import { useUiShell } from "../lib/ui-shell";
import { SegmentThumb } from "./ui/SegmentThumb";
import { type HotboardItem, type HotboardSnapshot, type ScanPlatform } from "../lib/api";
import { hotboardFreshness, hotboardMetric } from "../lib/hotboard-display";
import { fallbackCoverArt } from "../lib/fallback-cover";
import "../styles/scan-rankings.css";

export function scanHighlights(boards: ReadonlyArray<HotboardSnapshot>) {
  // 每榜前三，不以不同平台的热度口径重新排名，也不因跨榜重名丢失来源。
  return boards.flatMap(board => board.items.slice(0, 3).map((item, index) => ({ board, item, rank: index + 1 })));
}
type Entry = ReturnType<typeof scanHighlights>[number];

function Cover({ item }: { readonly item: HotboardItem }) {
  const [failed, setFailed] = useState(false);
  const url = typeof item.meta?.coverUrl === "string" ? item.meta.coverUrl : "";
  useEffect(() => setFailed(false), [url]);
  return <div className="sr-cover">
    {url && !failed
      ? <img src={url} alt={`${item.title}封面`} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      /* 无原书封面：统一兜底引擎出横幅画（书名在卡片正文里已有，bare 防双书名） */
      : <div className="sr-cover-fallback" role="img" aria-label={`${item.title} 封面`}
          style={{ backgroundImage: `url("${fallbackCoverArt(item.title)}")`, backgroundSize: "cover", backgroundPosition: "center" }} />}
  </div>;
}

export interface ScanRankingsData {
  readonly snapshots: ReadonlyArray<HotboardSnapshot>;
  readonly loading: boolean;
  readonly error: string;
  readonly onRefresh: () => void;
}
export function ScanRankings({ platforms, onAnalyze, snapshots, loading, error, onRefresh, view, disabled, actions }: ScanRankingsData & {
  readonly platforms: ReadonlyArray<ScanPlatform>;
  readonly view: "highlights" | "ranking";
  readonly disabled?: boolean;
  readonly actions?: ReactNode;
  readonly onAnalyze: (platform: string) => void;
}) {
  const desktop = useUiShell() === "desktop";
  const previewCount = desktop ? 5 : 6;
  const [selected, setSelected] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [canBrowse, setCanBrowse] = useState(false);
  const [position, setPosition] = useState(0);
  const [opened, setOpened] = useState<Entry | null>(null);
  const rail = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const drag = useRef<{ x: number; scroll: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const available = useMemo(() => {
    const ids = new Set(platforms.flatMap(platform => platform.boards.map(board => board.id)));
    return snapshots.filter(board => ids.has(board.id));
  }, [snapshots, platforms]);
  const entries = useMemo(() => scanHighlights(available), [available]);
  useEffect(() => {
    const node = rail.current;
    if (!node) return;
    const update = () => setCanBrowse(node.scrollWidth > node.clientWidth + 1);
    const observer = new ResizeObserver(update);
    observer.observe(node); update();
    return () => observer.disconnect();
  }, [entries.length]);
  const active = available.find(board => board.id === selected) ?? available[0];
  useEffect(() => {
    if (!opened) return;
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = overflow; previous?.focus({ preventScroll: true }); };
  }, [opened]);
  function browse(direction: number) {
    const node = rail.current;
    if (!node) return;
    const step = Number.parseFloat(getComputedStyle(node).getPropertyValue("--sr-step"));
    const next = Math.max(0, Math.min(node.scrollWidth - node.clientWidth, node.scrollLeft + direction * step * 3));
    node.scrollTo({ left: next, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
  function open(entry: Entry, trigger: HTMLElement) { trigger.focus({ preventScroll: true }); setSelected(entry.board.id); setOpened(entry); }
  return <section className={`sr sr--${view}${desktop ? " sr--compact" : ""}`} aria-label={view === "highlights" ? "各渠道榜首汇总" : "网文热榜"}>
    {view === "ranking" && <>
        <div className="sr-list-tools">{desktop && <h2>{platforms[0]?.name}</h2>}<nav className="sr-boards" aria-label="选择网文榜单"><SegmentThumb />{available.map(board => <button key={board.id} aria-pressed={board.id === active?.id} onClick={() => { setSelected(board.id); setExpanded(false); }}><span>{board.name.split("·").slice(1).join("·") || board.name}</span></button>)}</nav>

          <div className="sr-sync">{active && <time className={hotboardFreshness(active.updatedAt).stale ? "is-old" : ""}>{hotboardFreshness(active.updatedAt).text}</time>}<button aria-label="同步榜单" title="同步榜单" disabled={loading} onClick={onRefresh}><RefreshCw size={desktop ? 18 : 14} className={loading ? "spin" : ""} />{desktop && "同步榜单"}</button>{desktop && active && <small>{active.items.length} 本</small>}</div>{actions}</div>
    </>}
    {error && <p role="alert" className="sr-error">{error}</p>}
    {loading && !snapshots.length ? <p role="status" className="sr-status">正在读取网文榜单…</p> : !entries.length && !(desktop && view === "highlights" && platforms.length) ? <p className="sr-status">暂无已采集的书目。<button className="scan-secondary" disabled={loading} onClick={onRefresh}>同步榜单</button></p> : <>
      {view === "highlights" && desktop ? <>
        <header className="sr-preview-heading"><h2>各渠道榜首</h2><span>点击查看书籍详情</span></header>
        <div className="sr-channel-previews" aria-label="各渠道榜首预览">{platforms.map(platform => {
          const board = available.find(board => platform.boards.some(source => source.id === board.id) && board.items.length);
          const item = board?.items[0];
          return <div className="sr-channel-preview" key={platform.id}>{board && item ? <button type="button" onClick={event => open({ board, item, rank: 1 }, event.currentTarget)} aria-label={`${platform.name}榜首，${item.title}，查看详情`}><Cover item={item} /><span><small>{platform.name}</small><strong>{item.title}</strong></span></button> : <div><span className="sr-missing-cover" aria-hidden="true"><BookOpen size={22} /></span><span><small>{platform.name}</small><strong>暂未采集到书目</strong></span></div>}</div>;
        })}</div>
      </> : view === "highlights" && <div className="sr-stage sr-highlight-layout">
        <div className="sr-fan" ref={rail} role="region" aria-label="各榜前三封面卡墙" tabIndex={0}
          onScroll={event => { const node = event.currentTarget; setPosition(node.scrollLeft / Number.parseFloat(getComputedStyle(node).getPropertyValue("--sr-step"))); }}
          onKeyDown={event => { if (["ArrowLeft", "ArrowRight"].includes(event.key)) { event.preventDefault(); browse(event.key === "ArrowRight" ? 1 : -1); } }}
          onPointerDown={event => { if (event.pointerType !== "mouse" || event.button !== 0) return; drag.current = { x: event.clientX, scroll: event.currentTarget.scrollLeft, moved: false }; suppressClick.current = false; }}
          onPointerMove={event => { const start = drag.current; if (!start) return; const delta = event.clientX - start.x; if (Math.abs(delta) > 6) { start.moved = true; suppressClick.current = true; event.currentTarget.setPointerCapture(event.pointerId); event.currentTarget.classList.add("is-dragging"); event.currentTarget.scrollLeft = start.scroll - delta; } }}
          onPointerUp={event => { drag.current = null; event.currentTarget.classList.remove("is-dragging"); if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
          onPointerCancel={event => { drag.current = null; event.currentTarget.classList.remove("is-dragging"); }}
          onClickCapture={event => { if (suppressClick.current) { event.preventDefault(); event.stopPropagation(); suppressClick.current = false; } }}>
          {entries.map((entry, index) => {
            const offset = index % 6 - 2.5;
            return <div className="sr-slot" key={`${entry.board.id}-${entry.item.id}`} style={{ "--sr-turn": `${offset * 2}deg`, "--sr-drop": `${Math.abs(offset) * 4}px`, zIndex: 1 } as CSSProperties}>
              <button className="sr-card" onClick={event => open(entry, event.currentTarget)} aria-label={`${entry.item.title}，${entry.board.name}第${entry.rank}名，查看详情`}>
                <Cover item={entry.item} />
                <div className="sr-card-body"><div className="sr-card-source"><small title={entry.board.name}>{entry.board.name}</small><span>第{entry.rank}名</span></div><h3>{entry.item.title}</h3></div>
              </button>
            </div>;
          })}
        </div>
        {canBrowse && <div className="sr-browse-controls"><button aria-label="向左浏览榜首书籍" disabled={position < .1} onClick={() => browse(-1)}><ChevronLeft size={16} /></button><button aria-label="向右浏览榜首书籍" disabled={!!rail.current && rail.current.scrollLeft >= rail.current.scrollWidth - rail.current.clientWidth - 1} onClick={() => browse(1)}><ChevronRight size={16} /></button></div>}
      </div>}
      {view === "ranking" && <div className="sr-browser">
        {active && <div className="sr-ranking" aria-label={active.name}>
          {active.error && <p role="status" className="sr-error">采集异常，展示已有榜单</p>}
          <table><thead><tr><th>排名</th><th>作品 / 题材</th><th className="sr-author">作者</th><th>榜单指标</th><th><span className="sr-sr-only">查看详情</span></th></tr></thead><tbody>{active.items.slice(0, expanded ? active.items.length : previewCount).map((item, index) => {
            const metric = hotboardMetric(item);
            return <tr key={item.id}><td className={index < 3 ? "is-top" : ""}>{String(index + 1).padStart(2, "0")}</td><td><div className="sr-work">{desktop && <Cover item={item} />}<div><button className="sr-title" onClick={event => open({ board: active, item, rank: index + 1 }, event.currentTarget)}>{item.title}</button>{item.meta?.category && <small>{item.meta.category}</small>}{desktop && item.meta?.author && <small className="sr-mobile-author">{item.meta.author}</small>}</div></div></td><td className="sr-author">{item.meta?.author || "—"}</td><td className="sr-metric">{metric ? <><strong>{metric.value}</strong><small>{metric.label}</small></> : "—"}</td><td><button className="sr-eye" aria-label={`查看${item.title}详情`} onClick={event => open({ board: active, item, rank: index + 1 }, event.currentTarget)}><Eye size={16} /></button></td></tr>;
          })}</tbody></table>{!active.items.length && <p className="sr-status">该榜单暂未采集到书目。</p>}
          {active.items.length > previewCount && <footer className="sr-ranking-footer">{desktop && <span>当前展示{expanded ? `全部 ${active.items.length}` : `前 ${previewCount}`} 本</span>}<button className="sr-expand" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? "收起榜单" : `展开全部 ${active.items.length} 本`}</button></footer>}
        </div>}
      </div>}
    </>}
    {desktop && view === "ranking" && <p className="sr-metric-note">各平台指标口径不同，保留来源原始标签。</p>}
    {opened && <dialog ref={dialog} className="sr-dialog" aria-labelledby="sr-book-title" onCancel={() => setOpened(null)} onClick={event => { if (event.target === event.currentTarget) setOpened(null); }}><button className="sr-close" aria-label="关闭书籍详情" onClick={() => setOpened(null)}><X size={20} /></button><div className="sr-detail"><Cover item={opened.item} /><div><p>{opened.board.name} · 第 {opened.rank} 名</p><h2 id="sr-book-title">{opened.item.title}</h2><p>{[opened.item.meta?.author, opened.item.meta?.category].filter(Boolean).join(" · ")}</p><p>{hotboardMetric(opened.item)?.raw}</p></div></div><p className="sr-synopsis">{opened.item.summary || "该来源暂未提供简介，可前往原作了解更多。"}</p><footer>{opened.item.url && <a href={opened.item.url} target="_blank" rel="noreferrer">查看原作 <ExternalLink size={14} /></a>}<button className="scan-run" disabled={disabled} onClick={() => { const platform = platforms.find(value => value.boards.some(board => board.id === opened.board.id)); setOpened(null); if (platform) onAnalyze(platform.id); }}>查看本渠道报告</button></footer></dialog>}
  </section>;
}
