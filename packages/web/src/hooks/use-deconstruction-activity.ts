/** Source SSE refreshes the book snapshot and projects only its latest identified execution. */
import { useEffect, useRef, useState } from "react";
import { EventSource as HeaderEventSource } from "eventsource";
import type { DeconstructionExecution } from "../lib/api";
import { apiUrl, CREDENTIALS } from "../lib/api-origin";
import { authHeaders } from "../lib/auth-storage";
import { reduceExecutionLog, type ExecutionLogLine } from "../lib/execution-log";

export interface DeconstructionActivityLine {
  readonly sequence: number;
  readonly label: string;
  readonly detail?: string;
  readonly at: string;
  readonly stage?: string;
  readonly kind?: string;
  readonly chapterNumbers?: readonly number[];
}
export interface DeconstructionProcessLine extends ExecutionLogLine {
  readonly stage?: string;
  readonly activityKind?: string;
  readonly chapterNumbers?: readonly number[];
}
export type DeconstructionProcessLines = ReadonlyArray<DeconstructionProcessLine>;
interface ActivityState {
  slug?: string;
  execution?: DeconstructionExecution;
  lines: ReadonlyArray<DeconstructionActivityLine>;
  log: DeconstructionProcessLines;
  displayedAt?: number;
  streamSequence?: number;
}
const empty = (slug?: string): ActivityState => ({ slug, lines: [], log: [] });
function readExecution(value: unknown): DeconstructionExecution | undefined {
  if (!value || typeof value !== "object") return;
  const execution = value as Record<string, unknown>;
  if (typeof execution.id !== "string" || !execution.id || typeof execution.startedAt !== "string" || !Number.isFinite(Date.parse(execution.startedAt))
    || !["running", "completed", "partial", "failed"].includes(String(execution.status))) return;
  const origin = execution.origin as Record<string, unknown> | undefined;
  if (origin !== undefined && (!origin || typeof origin !== "object" || ![origin.sessionId, origin.runId, origin.callId].every(id => typeof id === "string" && id))) return;
  const operation = execution.operation as DeconstructionExecution["operation"];
  const validOperation = operation && typeof operation.label === "string" && typeof operation.at === "string" && Number.isFinite(Date.parse(operation.at));
  return { id: execution.id, startedAt: execution.startedAt, status: execution.status as DeconstructionExecution["status"],
    ...(origin ? { origin: origin as unknown as NonNullable<DeconstructionExecution["origin"]> } : {}), ...(validOperation ? { operation } : {}) };
}
const newerExecution = (current: DeconstructionExecution | undefined, incoming: DeconstructionExecution) => !current
  || incoming.id === current.id || Date.parse(incoming.startedAt) > Date.parse(current.startedAt);
const operationLine = (execution: DeconstructionExecution): DeconstructionProcessLine[] => execution.operation ? [{
  id: `execution:${execution.id}:${execution.operation.at}`, at: Date.parse(execution.operation.at), kind: "activity",
  label: execution.operation.label, detail: execution.operation.detail, stage: execution.operation.stage, activityKind: execution.operation.kind,
  ...(execution.status === "failed" ? { level: "error" as const } : {}), ...(execution.status === "completed" ? { done: true } : {}),
}] : [];

export function useDeconstructionActivity(slug: string | undefined, onChange?: () => void, snapshot?: DeconstructionExecution) {
  const [state, setState] = useState<ActivityState>(() => empty(slug));
  const [sequence, setSequence] = useState(0), [connected, setConnected] = useState(false);
  const changeRef = useRef(onChange); changeRef.current = onChange;

  useEffect(() => {
    setState(previous => previous.slug === slug ? previous : empty(slug));
    setSequence(0);
    if (!slug) return;
    let closed = false, changeFrame: number | undefined;
    const changed = () => {
      if (changeFrame === undefined) changeFrame = requestAnimationFrame(() => {
        changeFrame = undefined; if (!closed) changeRef.current?.();
      });
    };
    const query = new URLSearchParams({ backfill: "50" });
    let source: HeaderEventSource | null = null;
    source = new HeaderEventSource(apiUrl(`/api/v1/deconstructions/${encodeURIComponent(slug)}/events?${query}`), {
      fetch: async (input, init) => {
        const response = await fetch(input, { ...init, credentials: CREDENTIALS, headers: { ...init?.headers, ...authHeaders() } });
        if (response.status === 401 || response.status === 403) source?.close();
        return response;
      },
    });
    source.onopen = () => { if (!closed) { setConnected(true); changed(); } };
    source.onerror = () => { if (!closed) setConnected(false); };
    const receive = (type: "deconstruction:activity" | "deconstruction:llm", event: unknown) => {
      if (closed) return;
      try {
        const message = event as MessageEvent<string>;
        const data = JSON.parse(message.data) as Record<string, unknown>;
        const id = Number(message.lastEventId || 0), incoming = readExecution(data.execution);
        // Legacy/unbound events still refresh business state, but cannot acquire a new run's identity.
        if (incoming?.id) setState(previous => {
          const current = previous.slug === slug ? previous : empty(slug);
          if (!newerExecution(current.execution, incoming)) return current;
          const released = type === "deconstruction:activity" && data.kind === "run.released";
          if (current.execution?.id === incoming.id && current.execution.status !== "running"
            && !(released && incoming.status === current.execution.status)) return current;
          const same = current.execution?.id === incoming.id;
          const base = same ? current : empty(slug);
          const at = typeof data.at === "string" ? Date.parse(data.at) : NaN;
          const streamSequence = id > 0 ? Math.max(base.streamSequence ?? 0, id) : base.streamSequence;
          // Snapshot operations have no SSE sequence. Its timestamp still prevents
          // older replay from replacing the current line; equal-time new events remain valid.
          if (same && (id > 0 && base.streamSequence !== undefined && id <= base.streamSequence
            || Number.isFinite(at) && base.displayedAt !== undefined && at < base.displayedAt)) return { ...base, streamSequence };
          const ordered = { ...base, streamSequence, displayedAt: Number.isFinite(at) ? at : base.displayedAt };
          const execution = { ...(same ? current.execution : undefined), ...incoming };
          // Releasing the lock is transport/lifecycle cleanup, not the operation
          // the user was waiting for. Keep the settled business result and cause.
          if (released && execution.operation) return { ...ordered, execution, log: operationLine(execution) };
          if (type === "deconstruction:llm") {
            const log = reduceExecutionLog(base.log, { type, data }, {});
            const stage = base.log.at(-1)?.stage;
            return { ...ordered, execution, log: log.map((row, index) => index === log.length - 1 && stage ? { ...row, stage } : row) };
          }
          if (typeof data.label !== "string" || !data.label) return base;
          const chapterNumbers = Array.isArray(data.chapterNumbers) && data.chapterNumbers.every(number => typeof number === "number" && Number.isInteger(number) && number > 0)
            ? data.chapterNumbers as number[] : undefined;
          const line: DeconstructionActivityLine = {
            sequence: id, label: data.label, ...(typeof data.detail === "string" && data.detail ? { detail: data.detail } : {}),
            at: typeof data.at === "string" ? data.at : new Date().toISOString(),
            ...(typeof data.stage === "string" ? { stage: data.stage } : {}), ...(typeof data.kind === "string" ? { kind: data.kind } : {}),
            ...(chapterNumbers ? { chapterNumbers } : {}),
          };
          const next = reduceExecutionLog(base.log, { type, data: line }, {});
          const stage = line.stage ?? base.log.at(-1)?.stage;
          return { ...ordered, execution: { ...execution, operation: { label: line.label, detail: line.detail, at: line.at, stage: line.stage, kind: line.kind } },
            lines: [...base.lines.filter(item => item.sequence !== id), line].slice(-50),
            log: next.map((row, index) => index === next.length - 1 ? { ...row, ...(stage ? { stage } : {}), activityKind: line.kind, ...(chapterNumbers ? { chapterNumbers } : {}) } : row) };
        });
        setSequence(previous => Math.max(previous, id));
        if (type === "deconstruction:activity") changed();
      } catch { /* One malformed visibility event must not interrupt the stream. */ }
    };
    source.addEventListener("deconstruction:activity", event => receive("deconstruction:activity", event));
    source.addEventListener("deconstruction:llm", event => receive("deconstruction:llm", event));
    return () => { closed = true; source?.close(); if (changeFrame !== undefined) cancelAnimationFrame(changeFrame); setConnected(false); };
  }, [slug]);

  useEffect(() => {
    if (!slug || !snapshot) return;
    setState(previous => {
      const current = previous.slug === slug ? previous : empty(slug);
      if (!newerExecution(current.execution, snapshot)) return current;
      if (current.execution?.id !== snapshot.id) return { ...empty(slug), execution: snapshot, log: operationLine(snapshot), displayedAt: snapshot.operation ? Date.parse(snapshot.operation.at) : undefined };
      if (current.execution.status !== "running" && snapshot.status === "running") return current;
      const newerOperation = snapshot.operation && (!current.execution.operation || Date.parse(snapshot.operation.at) > Date.parse(current.execution.operation.at));
      const execution = { ...current.execution, ...snapshot, operation: newerOperation ? snapshot.operation : current.execution.operation ?? snapshot.operation };
      const ended = current.execution.status === "running" && snapshot.status !== "running";
      return { ...current, execution,
        displayedAt: newerOperation ? Math.max(current.displayedAt ?? 0, Date.parse(snapshot.operation!.at)) : current.displayedAt,
        log: (newerOperation || ended) && execution.operation ? operationLine(execution) : current.log };
    });
  }, [slug, snapshot]);

  const current = state.slug === slug ? state : empty(slug);
  return { lines: current.lines, log: current.log, execution: current.execution, sequence, connected };
}
