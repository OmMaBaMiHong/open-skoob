/**
 * 剧场顶部的编排进度条：六步走到哪一步、当前这步仿真跑了几轮、是否在等你拍板。
 * 数据来自六步编排快照 + 剧场仿真状态，没有编排（fast 档）时不显示。
 */
import { Check } from "lucide-react";
import { CREATION_STEP_LABELS_ZH, stepTypeOf, type WorkflowSnapshot } from "../../types/creation-loop";
import type { TheaterSimState } from "../../hooks/use-simulation-theater";

const DONE = new Set(["completed", "confirmed"]);

export function TheaterPipeline({ snapshot, sim }: { snapshot: WorkflowSnapshot | null; sim: TheaterSimState }) {
  // 同类步骤（多卷卷纲、多章正文）只显示最新一条
  const latest = new Map<string, WorkflowSnapshot["steps"][number]>();
  for (const step of snapshot?.steps ?? []) { const type = stepTypeOf(step.id); if (type && type !== "anchor") latest.set(type, step); }
  const steps = [...latest.entries()];
  if (!steps.length) return null;
  const currentType = snapshot?.currentStepId ? stepTypeOf(snapshot.currentStepId) : null;
  return <div className="tp-bar" aria-label="创作编排进度">
    {steps.map(([type, step], i) => {
      const now = type === currentType;
      const done = !now && DONE.has(step.status);
      const label = type === "chapter_write" && sim.currentChapter ? `第 ${sim.currentChapter} 章正文` : CREATION_STEP_LABELS_ZH[type as keyof typeof CREATION_STEP_LABELS_ZH] ?? type;
      return <span key={type} className="tp-seg">
        {i > 0 && <i className={`tp-line${done || now ? " is-done" : ""}`} />}
        <span className={`tp-step${done ? " is-done" : ""}${now ? " is-now" : ""}`}><span className="tp-dot">{done ? <Check size={11} /> : i + 1}</span>{label}</span>
      </span>;
    })}
    <span className="tp-meta">
      {sim.awaitingReview ? <b className="tp-gate">等你拍板</b> : sim.isRunning ? <b className="tp-live">推演中</b> : null}
      {sim.hasSimulation && <span>已推演 {sim.totalRuns} 场 · {sim.totalRounds} 轮</span>}
    </span>
  </div>;
}
