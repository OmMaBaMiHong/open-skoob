import type { ReactNode } from "react";
import type { AgentInteractionCommand, AgentInteractionSnapshot } from "../../lib/general-agent-contracts";
import { Button } from "../ui/Button";

/** One presentation and feedback controller for task controls and review across every chat. */
export function AgentInteractionActions({ actions, title, description, busy = false, reviewDisabled = false,
  compact = false, onView, viewDisabled, onAction, scope, extra }: {
  actions: AgentInteractionSnapshot["actions"]; title?: string; description?: string;
  busy?: boolean; reviewDisabled?: boolean; compact?: boolean; scope?: string;
  viewDisabled?: boolean; onView?: () => void; onAction: (kind: AgentInteractionCommand["kind"], feedback?: string) => void;
  /** 页面级便捷操作（如工作台的刷新进度/原样重跑）：摆进主按钮同一行的右侧空位。 */
  extra?: ReactNode;
}) {
  if (!actions.length) return null;
  return <div className={`agent-interaction-actions cop-review${compact ? " is-compact" : ""}`} role="group" aria-label="当前任务操作">
    {title && <strong>{title}</strong>}
    {description && (compact ? <details><summary>查看说明</summary><p>{description}</p></details> : <span>{description}</span>)}
    <div className="agent-interaction-action-buttons">
      {onView && <Button size="sm" variant="secondary" disabled={busy || viewDisabled} onClick={onView}>查看正文</Button>}
      {actions.filter(action => action.kind !== "reject").map(action => <Button key={action.kind} size={compact ? "sm" : "md"}
        variant={action.kind === "cancel" ? "ghost" : "primary"} disabled={busy || (action.kind === "confirm" && reviewDisabled)} onClick={() => onAction(action.kind,undefined)}>{action.label}</Button>)}
      {/* extra 平铺进同一行（用户裁决 2026-10-20）：不套框，一组快捷操作一个区域。 */}
      {extra}
    </div>
    {/* 修改意见不在这里收（用户裁决 2026-10-20）：这块是系统快捷操作区，
        用户想改什么，直接在下方输入框写要求即可。 */}
  </div>;
}
