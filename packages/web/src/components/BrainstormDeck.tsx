import { useEffect, useRef, useState, type CSSProperties } from "react";
import { ArrowRight, ChevronLeft, ChevronRight } from "lucide-react";
import type { BrainstormCard } from "../lib/api";
import { apiUrl } from "../lib/api-origin";
import { BookCover } from "./BookCover";

/** 与 r8.5 天王书架共用空间关系；详情和创作业务仍由 HotboardPanel 管理。 */
export function BrainstormDeck({ cards, loading, error, hasMore, onOpen, onLoadMore, onRetry, onBrowseChange }: {
  readonly cards: ReadonlyArray<BrainstormCard>;
  readonly loading: boolean;
  readonly error: string | null;
  readonly hasMore: boolean;
  readonly onOpen: (card: BrainstormCard) => void;
  readonly onLoadMore: () => void;
  readonly onRetry: () => void;
  readonly onBrowseChange?: (isLatest: boolean) => void;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const frame = useRef(0);
  const positionRef = useRef(1);
  const drag = useRef({ x: 0, y: 0, start: 0, down: false, moved: false, velocity: 0 });
  const [activeId, setActiveId] = useState<string | null>(null);
  const [position, setPosition] = useState(1);
  const activeIndex = Math.max(0, activeId ? cards.findIndex(card => card.id === activeId) : Math.min(1, cards.length - 1));
  const active = cards[activeIndex];
  const dates = [...new Set(cards.map(card => card.batchDate))];
  const place = (value: number) => { positionRef.current = value; setPosition(value); };
  const select = (index: number) => {
    const next = Math.max(0, Math.min(cards.length - 1, index));
    if (!cards[next]) return;
    setActiveId(cards[next].id);
    onBrowseChange?.(next <= 1);
    cancelAnimationFrame(frame.current);
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) { place(next); return; }
    const tick = () => {
      const delta = next - positionRef.current;
      if (Math.abs(delta) < .002) { place(next); return; }
      place(positionRef.current + delta * .14);
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  };
  useEffect(() => {
    cancelAnimationFrame(frame.current);
    const index = Math.max(0, activeId ? cards.findIndex(card => card.id === activeId) : Math.min(1, cards.length - 1));
    place(index);
    if (cards[index]) setActiveId(cards[index].id);
    return () => cancelAnimationFrame(frame.current);
  }, [cards]);
  const release = (cancelled = false) => {
    if (!drag.current.down) return;
    drag.current.down = false;
    if (drag.current.moved) select(Math.round(positionRef.current + (cancelled ? 0 : drag.current.velocity * 2)));
  };
  return (
    <section className="brainstorm-shelf" aria-label="AI 脑洞书架">
      <div className="bs-layout">
        <div className="bs-browse">
          {cards.length > 0 && <div ref={rail} className="bs-rail" aria-label="左右滑动浏览全部脑洞"
            onKeyDown={event => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const next = event.key === "Home" ? 0 : event.key === "End" ? cards.length - 1 : Math.max(0, Math.min(cards.length - 1, activeIndex + (event.key === "ArrowRight" ? 1 : -1)));
              select(next);
              rail.current?.querySelectorAll<HTMLButtonElement>(".bs-card")[next]?.focus({ preventScroll: true });
            }}
            onPointerDown={event => {
              if (event.button !== 0) return;
              cancelAnimationFrame(frame.current);
              drag.current = { x: event.clientX, y: event.clientY, start: positionRef.current, down: true, moved: false, velocity: 0 };
            }}
            onPointerMove={event => {
              const d = drag.current;
              if (!d.down) return;
              const dx = event.clientX - d.x;
              if (!d.moved && Math.abs(dx) <= Math.max(6, Math.abs(event.clientY - d.y))) return;
              if (!d.moved) { d.moved = true; event.currentTarget.setPointerCapture(event.pointerId); }
              const step = parseFloat(getComputedStyle(event.currentTarget).getPropertyValue("--bs-step")) || 200;
              const next = Math.max(-.35, Math.min(cards.length - .65, d.start - dx / step));
              d.velocity = next - positionRef.current;
              place(next);
            }}
            onPointerUp={event => { release(); if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
            onPointerCancel={() => release(true)}
            onPointerLeave={() => { if (drag.current.down && !drag.current.moved) { drag.current.down = false; select(activeIndex); } }}
            onClickCapture={event => { if (drag.current.moved && event.detail !== 0) { event.preventDefault(); event.stopPropagation(); drag.current.moved = false; } }}>
            <div className="bs-track">
              {cards.map((card, index) => {
                const offset = index - position;
                const distance = Math.abs(offset);
                const hidden = distance > 3.4;
                return <button key={card.id} type="button" className={`bs-card${active?.id === card.id ? " is-current" : ""}`}
                  style={{ "--bs-offset": offset, "--bs-depth": `${-distance * 130}px`, "--bs-angle": `${offset * -28}deg`, "--bs-scale": 1 - Math.min(distance, 3) * .06, "--bs-order": 10 - Math.round(distance * 2), "--bs-tone": index % 5, opacity: hidden ? 0 : 1, pointerEvents: hidden ? "none" : "auto" } as CSSProperties}
                  tabIndex={activeIndex === index ? 0 : -1} aria-label={`${card.title}，${activeIndex === index ? "查看完整脑洞" : "移到中央预览"}`} aria-current={activeIndex === index ? "true" : undefined}
                  onClick={() => { if (activeIndex === index) onOpen(card); else select(index); }}>
                  {/* 有 AI 封面显示 AI 封面；没有落统一兜底（牌面自叠书名，bare 防双书名） */}
                  <BookCover className="bs-cover-image" src={card.imageUrl ? apiUrl(card.imageUrl) : null} title={card.title} genre={card.genre} shape="portrait" bare alt="" />
                  <span className="bs-card-shade" />
                  <span className="bs-card-copy"><strong className="bs-title">{card.title}</strong><span className="bs-meta">{card.genre}</span></span>
                </button>;
              })}
            </div>
          </div>}
          {!cards.length && <p className="bs-empty">{loading ? "正在加载灵感…" : error || "灵感还在路上，先到下方找找素材。"}</p>}
          <footer className="bs-foot">
            <div className="bs-controls">
              <span>{cards.length ? `${activeIndex + 1} / ${cards.length}` : "暂无灵感"}</span>
              <button type="button" aria-label="向左浏览脑洞" disabled={activeIndex === 0 || !cards.length} onClick={() => select(activeIndex - 1)}><ChevronLeft size={18} /></button>
              <button type="button" aria-label="向右浏览脑洞" disabled={activeIndex >= cards.length - 1} onClick={() => select(activeIndex + 1)}><ChevronRight size={18} /></button>
            </div>
            {dates.length > 1 && <select aria-label="按日期定位脑洞" value="" onChange={event => {
              const index = cards.findIndex(card => card.batchDate === event.target.value);
              if (index >= 0) select(index);
            }}><option value="">往期日期</option>{dates.map(date => <option key={date} value={date}>{date}</option>)}</select>}
            <span className="bs-history" aria-live="polite">{loading ? "加载中…" : error ? <button type="button" onClick={onRetry}>加载失败，重试</button> : hasMore ? <button type="button" onClick={onLoadMore}>加载更早灵感 <ArrowRight size={13} /></button> : "已加载全部灵感"}</span>
          </footer>
        </div>
        {active && <aside className="bs-preview" aria-label="当前脑洞简介">
          <span className="bs-preview-kicker">{active.batchDate}</span>
          <h3>{active.title}</h3><span className="bs-preview-genre">{active.genre}</span>
          <p>{active.synopsis?.trim() || active.premise}</p>
          <span className="bs-preview-source">灵感来自 · {active.originalTitle || "故事灵感"}</span>
          <button type="button" onClick={() => onOpen(active)}>查看脑洞 · 开始写 <ArrowRight size={15} /></button>
        </aside>}
      </div>
    </section>
  );
}
