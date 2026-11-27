/**
 * 分段控件的滑动"珍珠"（液态玻璃规范 2026-10-05 · 选择控件）。
 *
 * 放进分段容器作为第一个子元素，它会跟着当前项
 * （aria-selected / aria-pressed / aria-current / .is-active / .is-on）滑过去。选中项的属性变化由
 * MutationObserver 接住，项宽变化（字体加载、窗口缩放）由 ResizeObserver 兜住；
 * `watch` 可选，只在选中项被整体替换（列表重建）时用来强制重新挂观察。
 * 经典外观下 CSS 把它隐藏，当前项仍用自己的选中样式。
 */
import { useLayoutEffect, useRef } from "react";

const ACTIVE = '[aria-selected="true"], [aria-pressed="true"], [aria-current="page"], .is-active, .is-on';

export function SegmentThumb({ watch }: { watch?: unknown }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const thumb = ref.current;
    const track = thumb?.parentElement;
    if (!thumb || !track) return;
    const place = () => {
      const on = track.querySelector<HTMLElement>(ACTIVE);
      if (!on) { thumb.style.opacity = "0"; return; }
      thumb.style.opacity = "1";
      thumb.style.width = `${on.offsetWidth}px`;
      thumb.style.transform = `translateX(${on.offsetLeft}px)`;
    };
    place();
    // 首次定位不播滑动，之后的切换才滑
    const frame = requestAnimationFrame(() => { thumb.dataset.ready = "true"; });
    // 测试环境（jsdom）和老浏览器可能没有这两个观察器：没有就只做首次定位
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    sizes?.observe(track);
    for (const child of Array.from(track.children)) if (child !== thumb) sizes?.observe(child);
    const states = typeof MutationObserver === "undefined" ? null : new MutationObserver(place);
    states?.observe(track, { subtree: true, childList: true, attributeFilter: ["class", "aria-current", "aria-selected", "aria-pressed"] });
    return () => { cancelAnimationFrame(frame); sizes?.disconnect(); states?.disconnect(); };
  }, [watch]);
  return <span ref={ref} className="skoob-seg-thumb" aria-hidden="true" />;
}
