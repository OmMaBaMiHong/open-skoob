/**
 * 空态（docs/design-system.md §12）：图标 + 一句话 + 可选行动。
 * 全站「暂无 xx」散装写法统一收编到这里。
 */
import "./ui.css";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

export function EmptyState({
  icon: Icon,
  title,
  hint,
  children,
}: {
  icon?: LucideIcon;
  title: ReactNode;
  hint?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="skoob-empty">
      {Icon && <Icon size={28} />}
      <strong>{title}</strong>
      {hint && <p>{hint}</p>}
      {children && <div className="skoob-empty-actions">{children}</div>}
    </div>
  );
}
