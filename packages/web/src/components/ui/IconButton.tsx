/**
 * 统一图标按钮（docs/design-system.md §12）：方形、只放图标。
 *
 * xs(26px) 给密集列表——不撑高行，触达范围由使用处的适配器用伪元素外扩
 * （先例：热榜行内的眼睛钮）；sm(30px) 给工具条/抽屉开关。
 * 带 href 时渲染为同规格 <a>（如「查看原文」这类外链小钮）。
 */
import "./ui.css";
import type { ButtonHTMLAttributes, AnchorHTMLAttributes, ReactNode } from "react";

export type IconButtonVariant = "ghost" | "secondary" | "danger";
export type IconButtonSize = "xs" | "sm";

const VARIANT = { ghost: "is-ghost", secondary: "is-secondary", danger: "is-danger" } as const;
const SIZE = { xs: "size-xs", sm: "size-sm" } as const;

type CommonProps = {
  variant?: IconButtonVariant;
  size?: IconButtonSize;
  className?: string;
  children?: ReactNode;
};

type IconButtonProps = CommonProps & ButtonHTMLAttributes<HTMLButtonElement>;
type IconButtonLinkProps = CommonProps & AnchorHTMLAttributes<HTMLAnchorElement> & { href: string };

function classes({ variant = "ghost", size = "sm", className }: CommonProps) {
  return ["skoob-icon-btn", VARIANT[variant], SIZE[size], className].filter(Boolean).join(" ");
}

export function IconButton({ variant, size, className, type, ...rest }: IconButtonProps) {
  return <button type={type ?? "button"} className={classes({ variant, size, className })} {...rest} />;
}

export function IconButtonLink({ variant, size, className, ...rest }: IconButtonLinkProps) {
  return <a className={classes({ variant, size, className })} {...rest} />;
}
