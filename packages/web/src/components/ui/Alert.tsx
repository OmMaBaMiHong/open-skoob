/**
 * 内联提示条（docs/design-system.md §12）：语义四色，页面内就地反馈。
 * 全局性、跨页面的通知另用 Toast；这里先覆盖「提交结果/读取失败」这类就地场景。
 */
import "./ui.css";
import type { ReactNode } from "react";

export type AlertTone = "ok" | "warn" | "danger" | "info";

const TONE = { ok: "is-ok", warn: "is-warn", danger: "is-danger", info: "is-info" } as const;

export function Alert({
  tone = "info",
  children,
  className,
}: {
  tone?: AlertTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div role={tone === "danger" ? "alert" : "status"} className={["skoob-alert", TONE[tone], className].filter(Boolean).join(" ")}>
      {children}
    </div>
  );
}
