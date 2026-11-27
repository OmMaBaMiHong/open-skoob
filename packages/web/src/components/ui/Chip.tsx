/**
 * 统一筛选胶囊（docs/design-system.md §12 · 液态玻璃规范 2026-10-05）。
 *
 * 用于"全部 / 可二创 / 玄幻"这类单选或多选筛选：按下态用 aria-pressed 表达，
 * 数字用 count 传，等宽显示。页面不要再写内联 style 的胶囊按钮。
 */
import "./ui.css";
import type { ButtonHTMLAttributes, ReactNode } from "react";

type ChipProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  pressed?: boolean;
  count?: number;
  children?: ReactNode;
};

export function Chip({ pressed = false, count, className, type, children, ...rest }: ChipProps) {
  return (
    <button type={type ?? "button"} aria-pressed={pressed}
      className={["skoob-chip", className].filter(Boolean).join(" ")} {...rest}>
      {children}
      {count !== undefined && <span className="skoob-chip-count">{count}</span>}
    </button>
  );
}
