import { useEffect, useRef } from "react";

/**
 * 横向拖拽滚动轨道 —— 按住鼠标左键左右拖即滚动，用于套餐墙这类一行轨道布局。
 *
 * 交互纪律（pointerdown 吞 click 的坑）：位移 ≥4px 才进入拖拽态；
 * 进入拖拽态后在捕获阶段吞掉本次 click，防止拖完松手误触卡片按钮。
 * 未过阈值就是普通点击，按钮行为完全不受影响。只认鼠标（触摸/触控板走原生滚动）。
 */
export function useDragScroll<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let startX = 0;
    let startScroll = 0;
    let pressed = false;
    let dragging = false;
    const DOWN = "pointerdown", MOVE = "pointermove", UP = "pointerup";
    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || e.button !== 0) return;
      pressed = true;
      dragging = false;
      startX = e.clientX;
      startScroll = el.scrollLeft;
    };
    const onMove = (e: PointerEvent) => {
      if (!pressed) return;
      const dx = e.clientX - startX;
      if (!dragging && Math.abs(dx) < 4) return;
      if (!dragging) {
        dragging = true;
        el.classList.add("is-drag-scrolling");
      }
      el.scrollLeft = startScroll - dx;
    };
    const onUp = () => {
      if (!pressed) return;
      pressed = false;
      // click 在 pointerup 之后才派发：先保持 dragging 让捕获阶段吞掉它，下一拍复位。
      if (dragging) window.setTimeout(() => {
        dragging = false;
        el.classList.remove("is-drag-scrolling");
      }, 0);
      else el.classList.remove("is-drag-scrolling");
    };
    const onClickCapture = (e: MouseEvent) => {
      if (!dragging) return;
      e.preventDefault();
      e.stopPropagation();
    };
    el.addEventListener(DOWN, onDown);
    window.addEventListener(MOVE, onMove);
    window.addEventListener(UP, onUp);
    el.addEventListener("click", onClickCapture, true);
    return () => {
      el.removeEventListener(DOWN, onDown);
      window.removeEventListener(MOVE, onMove);
      window.removeEventListener(UP, onUp);
      el.removeEventListener("click", onClickCapture, true);
    };
  }, []);
  return ref;
}
