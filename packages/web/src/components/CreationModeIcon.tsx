import type { JSX } from 'react';
/**
 * 三种创作模式的专属图标（侧栏菜单与模式选择共用）。
 *
 * 和 lucide 同一套笔画语言：24 viewBox、round 端点、currentColor 描边；
 * 每个图标多一处小面积"焰点"（--mode-accent），让三种模式在侧栏里一眼分得开：
 * - 长篇小说：一支笔落在稿纸上，笔尖一点火光——一步步写出来。
 * - 剧场演绎：两张相对的脸谱 + 头顶追光——角色同台推演。
 * - 互动影游：播放键 + 两条岔路——看的人自己选走向。
 */
import type { SVGProps } from "react";

export type CreationModeKey = "guide" | "theater" | "film";

const PATHS: Record<CreationModeKey, JSX.Element> = {
  guide: <>
    <path d="M5 4.5h8.5L18 9v10.5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-14a1 1 0 0 1 1-1Z" />
    <path d="M13.5 4.5V9H18" />
    <path d="M7.5 13h5M7.5 16.5h3" />
    <path d="m20.5 11.5-5.8 5.8-2.2.6.6-2.2 5.8-5.8a1.13 1.13 0 0 1 1.6 1.6Z" />
    <circle cx="12.6" cy="18" r="1.1" className="mode-accent" />
  </>,
  theater: <>
    <path d="M3.5 6.5c2.6-1.2 5.4-1.2 8 0v5.2a4 4 0 0 1-8 0V6.5Z" />
    <path d="M6 9.6h.01M9 9.6h.01" />
    <path d="M6 12.4c.8.7 2.2.7 3 0" />
    <path d="M12.5 9.5c2.6-1.2 5.4-1.2 8 0v5.2a4 4 0 0 1-8 0V9.5Z" />
    <path d="M15 12.6h.01M18 12.6h.01" />
    <path d="M15 16c.8-.7 2.2-.7 3 0" />
    <path d="M12 2.5v1.6M8.6 3.2l.6 1.2M15.4 3.2l-.6 1.2" className="mode-accent-stroke" />
  </>,
  film: <>
    <rect x="3" y="4.5" width="18" height="12" rx="3" />
    <path d="m10.2 8 4 2.5-4 2.5V8Z" className="mode-accent mode-accent-stroke" />
    <path d="M12 16.5v1.5M12 18l-4 2.5M12 18l4 2.5" />
  </>,
};

export function CreationModeIcon({ mode, size = 20, ...props }: { mode: CreationModeKey; size?: number } & SVGProps<SVGSVGElement>) {
  return <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={1.5}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`creation-mode-icon is-${mode}`} {...props}>
    {PATHS[mode]}
  </svg>;
}
