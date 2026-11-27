import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, ChevronLeft, Flame, History, RefreshCw, Search, X } from "lucide-react";
import { DesktopCapabilityHeading } from "./DesktopCapabilityHeading";
import { BookCover } from "./BookCover";
import { apiUrl } from "../lib/api-origin";
import type { BrainstormCard } from "../lib/api";

/** The same source cards and detail action, composed as an editorial book gallery. */
export function BrainstormGallery({ cards, loading, error, hasMore, onOpen, onChoose, choosingId, chooseError, onLoadMore, onRetry, onBrowseChange, shell = "desktop", featuredTarget }: {
  shell?: "web" | "desktop";
  featuredTarget?: HTMLElement | null;
  cards: readonly BrainstormCard[];
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  onOpen: (card: BrainstormCard) => void;
  onChoose: (card: BrainstormCard) => void;
  choosingId: string | null;
  chooseError: string | null;
  onLoadMore: () => void;
  onRetry: () => void;
  onBrowseChange: (latest: boolean) => void;
}) {
  const [firstId, setFirstId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [olderFrom, setOlderFrom] = useState<number | null>(null);
  const matched = query.trim() ? cards.filter(card => [card.title, card.genre, card.premise, card.synopsis].some(value => value?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))) : cards;
  const first = Math.max(0, matched.findIndex(card => card.id === firstId));
  const groupSize = shell === "desktop" ? 4 : 3;
  const visible = matched.slice(first, first + groupSize);
  useEffect(() => { onBrowseChange(first === 0 && !query.trim()); }, [first, query, onBrowseChange]);
  useEffect(() => {
    if (olderFrom === null) return;
    if (cards.length > olderFrom) { setFirstId(cards[olderFrom]!.id); setOlderFrom(null); }
    else if (error) setOlderFrom(null);
  }, [cards, olderFrom, error]);
  const browseOlder = () => { setQuery(""); setOlderFrom(cards.length); onLoadMore(); };
  const hasFeaturedSlot = shell === "web" && featuredTarget !== null && featuredTarget !== undefined;
  const renderCard = (card: BrainstormCard, index: number) => <article className={`inspiration-card${index === 0 && shell === "web" ? " is-featured" : ""}`} key={card.id}>
      <button className="inspiration-art" type="button" onClick={event => { event.currentTarget.focus({ preventScroll: true }); onOpen(card); }} aria-label={`查看《${card.title}》的故事详情`}>
        {index === 0 && shell === "web" && <span className="inspiration-scene" aria-hidden="true" />}
        <span className="inspiration-book"><BookCover src={card.imageUrl ? apiUrl(card.imageUrl) : null} title={card.title} genre={card.genre} shape="portrait" /></span>
      </button>
      {index === 0 && shell === "web" && <span className="inspiration-companions" aria-hidden="true">{visible.slice(1).map(companion => <span className="inspiration-book" key={companion.id}><BookCover src={companion.imageUrl ? apiUrl(companion.imageUrl) : null} title={companion.title} genre={companion.genre} shape="portrait" alt="" /></span>)}</span>}
      <div className="inspiration-copy">{shell === "desktop" && <div className="inspiration-meta"><span className="inspiration-genre">{card.genre}</span><time dateTime={card.batchDate}>{card.batchDate.slice(5).replace("-", "/")}</time></div>}<h2>{card.title}</h2>{shell === "web" && <span className="inspiration-genre">{card.genre}</span>}
        {(shell === "desktop" || index === 0) && <p className="inspiration-premise">{card.premise}</p>}
        {shell === "web" && <p className="inspiration-synopsis">{card.synopsis?.trim() || (index === 0 ? "" : card.premise)}</p>}
        <div className="inspiration-actions"><button type="button" className="inspiration-use" disabled={choosingId !== null} onClick={() => onChoose(card)} aria-label={`用《${card.title}》这个方向`}>{choosingId === card.id ? "正在读取…" : "用这个方向"} <ArrowRight size={18} /></button>
        {(shell === "desktop" || index === 0) && <button type="button" className="inspiration-open" aria-label={`查看《${card.title}》详情`} onClick={event => { event.currentTarget.focus({ preventScroll: true }); onOpen(card); }}>查看详情{shell === "web" && <ArrowRight size={16} />}</button>}</div>
      </div>
    </article>;
  const emptyState = <div className={`inspiration-empty${hasFeaturedSlot ? " inspiration-stage-state workspace-glass" : ""}`} role="status">
      <Flame size={30} /><h2>{query.trim() ? "没有匹配的故事方向" : loading ? "正在寻找故事灵感…" : error ? "灵感暂时未能加载" : "好故事，从你的一个想法开始"}</h2>
      <p>{query.trim() ? "换个关键词，或在输入框写下你的想法。" : error ? "连接暂时不可用。可以重试，或先在输入框写下你的想法。" : "也可以从创作资源选择榜单、模板或人物设定。"}</p>
      {error && <button type="button" onClick={onRetry}>重新加载</button>}
    </div>;
  const featured = visible.length ? renderCard(visible[0]!, 0) : emptyState;
  const paging = <div className="inspiration-paging"><span className="sr-only" aria-live="polite">{matched.length ? `${first + 1}–${Math.min(first + groupSize, matched.length)} / ${matched.length}` : ""}</span>
    {first > 0 && <button type="button" aria-label="上一组故事灵感" onClick={() => setFirstId(matched[Math.max(0, first - groupSize)]!.id)}><ChevronLeft size={18} /></button>}
    <button type="button" disabled={loading} onClick={() => { if (first + groupSize < matched.length) setFirstId(matched[first + groupSize]!.id); else if (shell === "desktop") { if (hasMore && !query.trim()) browseOlder(); else setFirstId(null); } else { setFirstId(null); onRetry(); } }}><RefreshCw size={18} />换一批</button>
  </div>;
  return <>
    {hasFeaturedSlot && createPortal(featured, featuredTarget)}
    <section className={`inspiration-gallery inspiration-gallery--${shell}`} aria-label="故事灵感" hidden={hasFeaturedSlot && visible.length === 0}>
    <label className="inspiration-search"><Search size={20} /><input type="search" aria-label="搜索故事方向" placeholder="搜索故事方向" value={query} onChange={event => { setQuery(event.target.value); setFirstId(null); }} />{query && <button type="button" aria-label="清除故事搜索" onClick={() => setQuery("")}><X size={16} /></button>}</label>
    {shell === "desktop" ? <>
      <DesktopCapabilityHeading artwork="brain" title="天魔脑洞" subtitle="找到一个值得写下去的故事。" action={paging} />
      <div className="inspiration-toolbar"><span><Flame size={18} />故事灵感 <small>最新与往期方向</small></span>{hasMore && <button type="button" disabled={loading} onClick={browseOlder}><History size={18} />{loading ? "正在加载…" : "更早的灵感"}</button>}</div>
    </> : <header className="inspiration-heading"><span>为你推荐<small>从真实的故事里，找到下一个灵感</small></span>{paging}</header>}
    {visible.length > 0 ? <div className="inspiration-content"><div className={`inspiration-grid${hasFeaturedSlot && visible.length === 2 ? " has-single-recommendation" : ""}`}>{visible.slice(hasFeaturedSlot ? 1 : 0).map((card, index) => renderCard(card, index + (hasFeaturedSlot ? 1 : 0)))}</div>
      {shell === "web" && <aside className="inspiration-index workspace-glass" aria-label="最新灵感">
        <header><h2><Flame size={20} aria-hidden="true" />最新灵感</h2>{hasMore && <button type="button" disabled={loading} onClick={onLoadMore}>更多 <ArrowRight size={14} /></button>}</header>
        <ol>{cards.slice(0, 5).map((card, index) => <li key={card.id}><button type="button" onClick={event => { event.currentTarget.focus({ preventScroll: true }); onOpen(card); }} aria-label={`查看《${card.title}》的灵感详情`}><span className={`inspiration-index-number${index < 3 ? " is-leading" : ""}`}>{index + 1}</span><strong>{card.title}</strong><small>{card.genre}</small></button></li>)}</ol>
      </aside>}
    </div> : !hasFeaturedSlot && emptyState}
    {chooseError && <p className="inspiration-error" role="alert">{chooseError}</p>}
    {cards.length > 0 && (error || (hasMore && shell === "web")) && <footer className="inspiration-history">{error ? <button type="button" onClick={onRetry}>加载失败，重试</button> : <button type="button" disabled={loading} onClick={onLoadMore}>{loading ? "正在加载…" : "浏览更早的灵感"}<ArrowRight size={14} /></button>}</footer>}
  </section></>;
}
