import { Check, Loader2 } from "lucide-react";

/** Stage presentation only; each workspace keeps its own workflow and selection. */
export function WorkflowStageRail({ stages, onSelect, label = "创作阶段" }: {
  stages: { id: string; label: string; subtitle?: string; state: string; selected: boolean; disabled?: boolean }[];
  onSelect: (id: string) => void; label?: string;
}) {
  return <nav className="wb-rail" aria-label={label}>{stages.map((stage,index) => <button type="button" key={stage.id}
    className={`wb-rail-step is-${stage.state}${stage.selected ? " is-active" : ""}`} aria-current={stage.selected ? "step" : undefined}
    disabled={stage.disabled} onClick={() => onSelect(stage.id)} title={stage.subtitle}>
    <span className="wb-rail-dot">{stage.state === "done" ? <Check size={11} /> : stage.state === "running" ? <Loader2 size={11} className="spin" /> : index+1}</span>
    <span className="wb-rail-name">{stage.label}</span>
  </button>)}</nav>;
}
