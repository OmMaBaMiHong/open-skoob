import { useRef, useState } from "react";

/**
 * 鼠标按住拖动横滑（2026-10-09 从 CreateFeatureRail 提取共用）。
 *
 * 触控板/触屏沿原生 overflow-x 滚动，不抢默认行为；鼠标按住后拖动补齐。
 * 拖过 4px 阈值才捕获指针并吞掉落点 click——普通点击照常落在芯片上
 * （pointerdown 即 capture 会吞 click，必须过阈值后再捕获）。
 *
 * 用法：const track = useDragToScroll<HTMLDivElement>(disabled);
 *       <div ref={track.ref} className={track.dragging ? "is-dragging" : ""} {...track.handlers}>…</div>
 * 容器需自带 overflow-x: auto；内容超出才有得拖（hook 内已判宽）。
 */
export function useDragToScroll<T extends HTMLDivElement>(disabled = false) {
  const ref = useRef<T>(null);
  const drag = useRef({ active: false, moved: false, pointerId: -1, startX: 0, startScroll: 0 });
  const [dragging, setDragging] = useState(false);

  const onPointerDown = (event: React.PointerEvent) => {
    if (event.pointerType !== "mouse" || event.button !== 0 || disabled) return;
    const node = ref.current;
    if (!node || node.scrollWidth <= node.clientWidth) return;
    drag.current = { active: true, moved: false, pointerId: event.pointerId, startX: event.clientX, startScroll: node.scrollLeft };
    setDragging(true);
  };
  const onPointerMove = (event: React.PointerEvent) => {
    const node = ref.current;
    if (!drag.current.active || !node) return;
    const dx = event.clientX - drag.current.startX;
    if (!drag.current.moved) {
      if (Math.abs(dx) < 4) return;
      drag.current.moved = true;
      // 拖动成立才捕获指针：普通点击不捕获，click 仍落在芯片上不被吞
      node.setPointerCapture(drag.current.pointerId);
    }
    node.scrollLeft = drag.current.startScroll - dx;
  };
  const endDrag = () => {
    if (!drag.current.active) return;
    drag.current.active = false;
    setDragging(false);
    const node = ref.current;
    if (node?.hasPointerCapture?.(drag.current.pointerId)) node.releasePointerCapture(drag.current.pointerId);
  };
  const onClickCapture = (event: React.MouseEvent) => {
    if (!drag.current.moved) return;
    drag.current.moved = false;
    event.preventDefault();
    event.stopPropagation();
  };

  return {
    ref,
    dragging,
    handlers: { onPointerDown, onPointerMove, onPointerUp: endDrag, onPointerCancel: endDrag, onClickCapture },
  };
}
