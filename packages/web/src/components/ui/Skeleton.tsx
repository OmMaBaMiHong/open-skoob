/**
 * 骨架屏块（docs/design-system.md §12）：加载占位。灰块呼吸，不转圈。
 * 用法：<Skeleton style={{ height: 44 }} /> 或若干条拼出列表形状。
 */
import "./ui.css";
import type { CSSProperties } from "react";

export function Skeleton({
  style,
  className,
}: {
  style?: CSSProperties;
  className?: string;
}) {
  return <div className={["skoob-skeleton", className].filter(Boolean).join(" ")} style={style} aria-hidden="true" />;
}
