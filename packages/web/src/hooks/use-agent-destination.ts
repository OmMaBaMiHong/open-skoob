import { useEffect, useRef } from "react";
import type { GeneralAgentState } from "../lib/general-agent-state";
import type { AgentDestination } from "../lib/general-agent-contracts";

/** Both conversation and book pages follow persisted tool receipts, never guessed task IDs. */
export function useAgentDestination(options: {
  sessionId: string | null | undefined;
  state: GeneralAgentState | null;
  connection: string;
  restoreHistory?: boolean;
  accept?: (destination: AgentDestination) => boolean;
  onDestination: (callId: string, destination: AgentDestination) => void | boolean | Promise<void | boolean>;
}) {
  const history = useRef<{ sessionId: string; cursor: number; pending: Set<string> } | null>(null);
  const handled = useRef(new Set<string>());
  const latest = useRef(options); latest.current = options;
  useEffect(() => {
    const { sessionId, state, connection, restoreHistory } = options;
    if (!sessionId || !state || connection !== "connected") return;
    if (history.current?.sessionId !== sessionId) {
      history.current = { sessionId, cursor: restoreHistory ? state.cursor : -1,
        pending: new Set(Object.entries(state.tools).filter(([, tool]) => tool.status !== "succeeded").map(([key]) => key)) };
      if (restoreHistory) return;
    }
    const tool = Object.values(state.tools).filter(tool => tool.status === "succeeded" && tool.destination
      && (tool.order > history.current!.cursor || history.current!.pending.has(`${tool.runId}:${tool.callId}`))
      && (!latest.current.accept || latest.current.accept(tool.destination))).sort((a, b) => a.order - b.order).at(-1);
    if (!tool?.destination) return;
    const key = `skoob:agent-destination:${sessionId}:${tool.runId}:${tool.callId}`;
    if (handled.current.has(key)) return;
    try { if (sessionStorage.getItem(key)) return; } catch { /* In-memory receipts still work. */ }
    handled.current.add(key);
    // Remember only after opening succeeds. The page's existing error UI handles failure.
    void Promise.resolve(latest.current.onDestination(tool.callId, tool.destination)).then(opened => {
      if (opened === false) { handled.current.delete(key); return; }
      try { sessionStorage.setItem(key, "opened"); } catch { /* In-memory receipt retained. */ }
    }).catch(() => { handled.current.delete(key); });
  }, [options.sessionId, options.state, options.connection, options.restoreHistory]);
}
