import type { DeconstructionProcessLine, DeconstructionProcessLines } from "../../hooks/use-deconstruction-activity";

type ProcessRow = DeconstructionProcessLine & { modelProgress?: string; chapterProgress?: string };
const completed = (kind?: string) => kind === "master.passed" || kind === "run.succeeded";
const failed = (kind?: string) => kind === "master.gate-failed" || kind === "run.failed";
const paused = (kind?: string) => kind === "run.paused";
const sameStage = (left: ProcessRow, right: DeconstructionProcessLine) => !left.stage || !right.stage || left.stage === right.stage;

/** Keep only the current operation and its streamed counters; source history stays intact. */
export function deconstructionCurrentProcess(lines: DeconstructionProcessLines): ProcessRow | undefined {
  let current: ProcessRow | undefined;
  for (const line of lines) {
    if (current && current.kind === line.kind && current.label === line.label && current.activityKind === line.activityKind && sameStage(current, line)) {
      current = { ...current, ...line, id: current.id };
      continue;
    }
    if (current && sameStage(current, line) && (line.kind === "llm" || line.activityKind === "stage.progress")) {
      current = { ...current, ...(line.kind === "llm"
        ? { modelProgress: [line.label, line.detail].filter(Boolean).join(" · ") }
        : { chapterProgress: line.detail ?? line.label }) };
      continue;
    }
    current = line;
  }
  return current;
}

/** A single live line replaces its text as source events arrive. */
export function DeconstructionActivityLog({ lines, running = false, inline = false }: { readonly lines: DeconstructionProcessLines; readonly running?: boolean; readonly inline?: boolean }) {
  const line = deconstructionCurrentProcess(lines);
  if (!line) return null;
  const error = failed(line.activityKind) || line.level === "error";
  const done = completed(line.activityKind) || line.done;
  const active = running && !error && !done && !paused(line.activityKind);
  const progress = [line.chapterProgress, line.modelProgress].filter(Boolean).join(" · ");
  const text = [line.label, line.detail, progress].filter(Boolean).join(" · ");
  const Container = inline ? "span" : "div", Row = inline ? "span" : "p";
  return <Container className={`dca-log${inline ? " is-inline" : ""}`} aria-label="拆书实时进展" role="log" aria-live="polite" aria-atomic="true">
    <Row className={`dca-line is-current${active ? " is-running" : ""}${error ? " is-error" : ""}${done ? " is-done" : ""}`} aria-current="step" data-stage={line.stage}>
      <span className="dca-mark" aria-hidden="true"><span className="dca-dot" /></span>
      <span className="dca-body" title={text}>
        <span key={text} className="dca-update"><span className="dca-label">{line.label}</span>
          {line.detail && <span className="dca-detail">{line.detail}</span>}
          {progress && <span className="dca-progress">{progress}</span>}
        </span>
      </span>
    </Row>
  </Container>;
}
