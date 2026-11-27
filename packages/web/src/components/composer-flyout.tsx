import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * WorkBuddy 式级联悬浮卡（2026-10-04 老板定案）：
 * 每一级菜单都是一张独立浮卡——一级贴着「+」按钮上方弹，二级贴着悬停行右侧弹，
 * 三级再往右。portal 到 body + position:fixed，浮出右侧边栏压在内容上，
 * 不再塞在侧栏容器里；也不许在面板内下钻（返回箭头+就地换内容已废除）。
 *
 * rect 是锚点（按钮/行）的视口坐标；卡片先按锚点贴出来，渲染后实测自身高度
 * 再钳回视口内（向上翻或下移），避免首帧闪跳。
 */
export interface FlyoutAnchor { readonly x: number; readonly y: number; readonly height?: number }

export function FlyoutCard({ anchor, side, width, label, testId, children }: {
  /** 锚点：level1 传「+按钮上缘中点」（卡片在按钮上方展开）；level2/3 传「活动行右缘中点」。 */
  readonly anchor: FlyoutAnchor;
  /** "up" 向上展开；"right" 向右；"down" 从触发点下缘展开，空间不足可向上。 */
  readonly side: "up" | "right" | "down";
  readonly width: number;
  readonly label: string;
  readonly testId?: string;
  readonly children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const height = el.offsetHeight;
      const cardWidth = el.offsetWidth;
      const margin = 8;
      let left: number;
      let top: number;
      if (side === "up") {
        left = anchor.x - cardWidth / 2;
        top = anchor.y - height - margin;
      } else if (side === "down") {
        left = anchor.x - cardWidth / 2;
        top = anchor.y + margin;
        if (top + height > window.innerHeight - margin && anchor.y - (anchor.height ?? 0) - height - margin >= margin) {
          top = anchor.y - (anchor.height ?? 0) - height - margin;
        }
      } else {
        left = anchor.x + margin;
        top = anchor.y - 6;
      }
      left = Math.min(Math.max(left, margin), window.innerWidth - cardWidth - margin);
      top = Math.min(Math.max(top, margin), window.innerHeight - height - margin);
      const next = { left: Math.round(left), top: Math.round(top) };
      setPos(previous => previous?.left === next.left && previous.top === next.top ? previous : next);
    };
    place();
    // 字体/列表异步撑高后校正一次。
    const raf = requestAnimationFrame(place);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(el);
    window.addEventListener("resize", place);
    return () => { cancelAnimationFrame(raf); observer?.disconnect(); window.removeEventListener("resize", place); };
  }, [anchor.x, anchor.y, anchor.height, side, width, children]);

  return createPortal(
    <div ref={ref} className="composer-flyout" role="dialog" aria-label={label} data-testid={testId}
      style={{ position: "fixed", width, maxWidth: "calc(100vw - 16px)", visibility: pos ? "visible" : "hidden", left: pos?.left ?? 0, top: pos?.top ?? 0 }}>
      {children}
    </div>,
    document.body,
  );
}
