/**
 * 连续恢复计数 —— 自动恢复该在什么时候放弃。
 *
 * 回归（2026-08-29）：原先用 worker 里的内存 `Set` 记「本进程恢复过了」，
 * 两头都不对：
 *   - 进程一重启集合就空，无限重启等于无限重试；
 *   - 一本长书跑几天、正常重启十几次，又会被当成「反复失败」——
 *     它明明每次都在推进。
 *
 * 判据应该是**连续**恢复次数：只要有一步成功确认就归零。
 * 这个事实事件日志里本来就有，不该另存一份（内存或数据库都不该）。
 */
import { describe, it, expect } from "vitest";
import { countConsecutiveResumes } from "./tianwang-runtime.js";
import type { PersistedWorkflowEvent } from "@skoob/core";

/** 只有 type 参与计数，其余字段填占位即可。 */
function ev(type: string): PersistedWorkflowEvent {
  return {
    id: `e-${type}`, workflowId: "wf", sequence: 0, type,
    occurredAt: "2026-08-29T00:00:00.000Z", data: {},
  } as unknown as PersistedWorkflowEvent;
}
const seq = (...types: string[]): PersistedWorkflowEvent[] => types.map(ev);

describe("countConsecutiveResumes", () => {
  it("manual retry starts a fresh automatic budget even after historical exhaustion", () => {
    const user = { ...ev("workflow.resumed"), data: { source: "user" } };
    const previous = seq("step.confirmed", "workflow.resumed", "workflow.resumed", "workflow.resumed");
    expect(countConsecutiveResumes([...previous, user])).toBe(0);
    expect(countConsecutiveResumes([...previous, user, ev("step.failed"), ev("workflow.resumed")])).toBe(1);
    expect(countConsecutiveResumes([...previous, user, ...seq("workflow.resumed", "workflow.resumed", "workflow.resumed")])).toBe(3);
  });
  it("从没恢复过 → 0", () => {
    expect(countConsecutiveResumes(seq(
      "workflow.created", "step.started", "step.confirmed",
    ))).toBe(0);
  });

  it("恢复后一步都没跑成 → 累计", () => {
    expect(countConsecutiveResumes(seq(
      "step.confirmed",
      "workflow.resumed", "step.started", "step.failed",
      "workflow.resumed", "step.started", "step.failed",
    ))).toBe(2);
  });

  it("恢复后跑成了一步 → 归零（长任务不会被误封）", () => {
    expect(countConsecutiveResumes(seq(
      "workflow.resumed", "step.started", "step.failed",
      "workflow.resumed", "step.started", "step.confirmed",
    ))).toBe(0);
  });

  it("跑成之后又恢复 → 只数最近这一段", () => {
    expect(countConsecutiveResumes(seq(
      "workflow.resumed", "workflow.resumed", "workflow.resumed",
      "step.confirmed",
      "workflow.resumed",
    ))).toBe(1);
  });

  it("空事件 → 0，不抛", () => {
    expect(countConsecutiveResumes([])).toBe(0);
  });

  it("全是恢复、一步没成 → 全数进去（这正是要拦的情况）", () => {
    expect(countConsecutiveResumes(seq(
      "workflow.created",
      "workflow.resumed", "workflow.resumed", "workflow.resumed",
      "workflow.resumed", "workflow.resumed", "workflow.resumed",
    ))).toBe(6);
  });

  it("step.failed 不影响计数 —— 失败本身不是恢复", () => {
    expect(countConsecutiveResumes(seq(
      "step.confirmed", "step.started", "step.failed", "step.failed",
    ))).toBe(0);
  });

  it("output-written 但没 confirmed 时不归零 —— 只有确认才算推进", () => {
    expect(countConsecutiveResumes(seq(
      "step.confirmed",
      "workflow.resumed", "step.output-written",
      "workflow.resumed",
    ))).toBe(2);
  });
});
