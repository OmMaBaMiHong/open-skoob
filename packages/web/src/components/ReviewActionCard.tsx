import { AgentInteractionActions } from "./agent/AgentInteractionActions";
import type { WorkbenchReviewAction } from "../lib/workbench-chat";
import type { ReactNode } from "react";

/**
 * 审阅门卡片 —— 工作台右栏与剧场六师群共用。
 *
 * 数据形状（WorkbenchReviewAction）由各页面按循环快照生成；确认动作两边
 * 走的是同一个 loop_review 接口，谁先点通过，快照状态都同步推进。
 */
export function ReviewActionCard({ action, busy = false, compact = false, onView, extra }: {
  readonly action: WorkbenchReviewAction;
  /** 页面级忙态（发送中/确认中），叠加在动作自身的 disabled 之上。 */
  readonly busy?: boolean;
  readonly compact?: boolean;
  readonly onView?: () => void;
  /** 页面级便捷操作：摆进「通过」按钮同一行的右侧空位（用户裁决 2026-10-20）。 */
  readonly extra?: ReactNode;
}) {
  return <AgentInteractionActions title={`待你审阅 · ${action.label}`} description={action.description || "在中间审阅本步内容。想改哪里，直接在下方输入框写要求；点击通过则继续创作。"}
    actions={[{ kind:"confirm",label:`通过${action.label}，继续` }]} reviewDisabled={action.disabled} busy={busy} compact={compact} onView={onView} onAction={action.onConfirm} extra={extra} />;
}
