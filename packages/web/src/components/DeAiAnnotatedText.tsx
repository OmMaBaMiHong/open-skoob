/**
 * DeAiAnnotatedText —— 原文标注视图：问题文字上底色，点击弹出备注卡。
 *
 * 交互约定（老板 2026-09-26 拍板）：底色高亮 + 点击气泡，不做连线。
 * 高亮色即档位色（人工绿 / 疑似琥珀 / AI 红 / 灰=提示），一眼看清哪段什么判定；
 * 备注卡放得下一句结论 + 建议，比 tooltip 容量大、比侧栏连线省事。
 *
 * 备注卡用 position: fixed 贴着点击位置弹出，滚动/缩放/点空白处即关——
 * 标注视图是「读」的场景，没有拖拽和滚动跟随需求，简单方案就够。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { layoutAnnotations, type DeAiAnnotation } from "../lib/deai-annotations";

interface ActiveAnnotation {
  readonly annotation: DeAiAnnotation;
  readonly x: number;
  readonly y: number;
}

/** 备注卡离点击点的间距与视口安全边距。 */
const POPOVER_OFFSET = 10;
const POPOVER_MARGIN = 12;

export function DeAiAnnotatedText({ content, annotations }: {
  readonly content: string;
  readonly annotations: ReadonlyArray<DeAiAnnotation>;
}) {
  const [active, setActive] = useState<ActiveAnnotation | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const pieces = useMemo(() => layoutAnnotations(content, annotations), [content, annotations]);

  const close = useCallback(() => setActive(null), []);

  useEffect(() => {
    if (!active) return;
    const onMouseDown = (event: MouseEvent) => {
      if (popoverRef.current?.contains(event.target as Node)) return;
      close();
    };
    // 滚动/缩放后气泡会飘离锚点，直接关掉比跟着挪更稳。
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [active, close]);

  const open = useCallback((annotation: DeAiAnnotation, el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    setActive({ annotation, x: rect.left, y: rect.bottom });
  }, []);

  // 备注卡贴着被点的高亮下方；贴右缘时往回收，保证不出视口。
  const popoverLeft = active ? Math.max(POPOVER_MARGIN, Math.min(active.x, window.innerWidth - POPOVER_MARGIN - 300)) : 0;
  const popoverTop = active ? Math.max(POPOVER_MARGIN, Math.min(active.y + POPOVER_OFFSET, window.innerHeight - 220)) : 0;

  return (
    <div className="deai-annotated" id="deai-annotated-view">
      {pieces.map((piece, index) => piece.annotation ? (
        <mark
          key={index}
          data-ann-id={piece.annotation.id}
          role="button"
          tabIndex={0}
          aria-label={piece.annotation.title}
          className={`deai-ann is-${piece.annotation.tone} ${active?.annotation.id === piece.annotation.id ? "is-active" : ""}`}
          onClick={(e) => open(piece.annotation!, e.currentTarget)}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(piece.annotation!, e.currentTarget); } }}
        >
          {piece.text}
        </mark>
      ) : (
        <span key={index}>{piece.text}</span>
      ))}

      {active && (
        <div
          ref={popoverRef}
          className="deai-ann-pop"
          role="dialog"
          style={{ left: popoverLeft, top: popoverTop }}
        >
          <div className={`deai-ann-pop-t is-${active.annotation.tone}`}>{active.annotation.title}</div>
          {active.annotation.note && <div className="deai-ann-pop-note">{active.annotation.note}</div>}
          <div className="deai-ann-pop-quote">「{content.slice(active.annotation.start, active.annotation.end).slice(0, 60)}
            {active.annotation.end - active.annotation.start > 60 ? "…" : ""}」</div>
        </div>
      )}
    </div>
  );
}

/** 右栏列表联动：把某条标注滚进视野并闪一下。找不到（没渲染/被丢弃）时静默。 */
export function focusDeAiAnnotation(id: string): void {
  const el = document.querySelector<HTMLElement>(`#deai-annotated-view [data-ann-id="${id}"]`);
  if (!el) return;
  el.scrollIntoView({ block: "center", behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  el.classList.add("is-flash");
  setTimeout(() => el.classList.remove("is-flash"), 1200);
}
