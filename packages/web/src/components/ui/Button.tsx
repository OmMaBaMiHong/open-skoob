/**
 * 统一按钮（docs/design-system.md §12）。
 *
 * 全站只允许这一套按钮实现：四变体 × 三尺寸 × 可选胶囊。
 * 模块自造的 .xx-btn 一律收编到这里（对照表见规范附录 B）；
 * 新按钮先问自己能不能用这四变体表达，不能就先改规范再写码。
 */
import "./ui.css";
import type { ButtonHTMLAttributes, AnchorHTMLAttributes, ReactNode } from "react";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

const BASE = "skoob-btn";
const VARIANT: Record<ButtonVariant, string> = {
  primary: "is-primary",
  secondary: "is-secondary",
  ghost: "is-ghost",
  danger: "is-danger",
};
const SIZE: Record<ButtonSize, string> = {
  sm: "size-sm",
  md: "size-md",
  lg: "size-lg",
};

// These approved surfaces have their own geometry, including full-size media tiles.
const SURFACE = {
  composerTool: "cp-btn",
  desk: "dh-btn",
  deskPrimary: "dh-btn is-primary",
  deskGlass: "dh-btn is-glass",
  templatePrimary: "td-button td-button-primary",
  templateSecondary: "td-button td-button-secondary",
  templateQuiet: "td-button td-button-quiet",
} as const;
type StandardAppearance = {
  surface?: never;
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** 胶囊形（标签、分段类动作）。 */
  pill?: boolean;
};
type SurfaceAppearance = { surface: keyof typeof SURFACE; variant?: never; size?: never; pill?: never };
type Appearance = StandardAppearance | SurfaceAppearance;
type CommonProps = Appearance & { children?: ReactNode };

type ButtonProps = CommonProps & ButtonHTMLAttributes<HTMLButtonElement>;
type ButtonLinkProps = CommonProps & AnchorHTMLAttributes<HTMLAnchorElement> & { href: string };

function classes(appearance: Appearance, extra?: string) {
  if (appearance.surface) return [SURFACE[appearance.surface], extra].filter(Boolean).join(" ");
  const { variant = "secondary", size = "md", pill } = appearance;
  return [BASE, VARIANT[variant], SIZE[size], ...(pill ? ["is-pill"] : []), extra]
    .filter(Boolean)
    .join(" ");
}

/**
 * 给 react-router 的 Link / NavLink 这类自渲染元素套统一按钮外观——
 * 直接用 <Button> 会丢 SPA 跳转，用 <a href> 会整页刷新，这里只借类名。
 */
export function buttonClass(opts: Appearance = {}, extra?: string) {
  return classes(opts, extra);
}

export function Button({ variant, size, pill, surface, className, type, ...rest }: ButtonProps) {
  return (
    <button
      type={type ?? "button"}
      className={classes(surface ? { surface } : { variant, size, pill }, className)}
      {...rest}
    />
  );
}

/** 同规格的链接按钮：跳转用 <a>，动作语义和悬停态与 Button 完全一致。 */
export function ButtonLink({ variant, size, pill, surface, className, ...rest }: ButtonLinkProps) {
  return <a className={classes(surface ? { surface } : { variant, size, pill }, className)} {...rest} />;
}
