import { useCallback, useEffect, useState } from "react";
import { fetchAgentCards, type GraphAgent } from "../lib/api";

/** The book's PG roster, using the existing short-card pagination contract. */
export function useBookSettings(bookId: string | undefined, kind: string | null, revision: string) {
  const key = `${bookId}:${kind}:${revision}`;
  const [state, setState] = useState<{ key: string; agents: readonly GraphAgent[]; loading: boolean; error: string; hasMore: boolean }>({ key: "", agents: [], loading: false, error: "", hasMore: false });
  const [page, setPage] = useState({ key: "", offset: 0 });
  const offset = page.key === key ? page.offset : 0;
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt(value => value + 1), []);
  useEffect(() => {
    if (!bookId || !kind) return;
    const controller = new AbortController();
    setState(previous => ({ key, agents: previous.key === key ? previous.agents : [], loading: true, error: "", hasMore: false }));
    void fetchAgentCards(bookId, offset, "", controller.signal, kind === "all" ? undefined : kind).then(agents => {
      if (!controller.signal.aborted) setState(previous => ({ key, agents: offset ? [...previous.agents, ...agents] : agents, loading: false, error: "", hasMore: agents.length === 100 }));
    }).catch(error => {
      if (!controller.signal.aborted) setState(previous => ({ ...previous, loading: false, error: error instanceof Error ? error.message : "设定名册读取失败" }));
    });
    return () => controller.abort();
  }, [bookId, kind, key, offset, attempt]);
  const current = state.key === key ? state : { agents: [], loading: Boolean(bookId && kind), error: "", hasMore: false };
  return { ...current, reload, loadMore: () => setPage({ key, offset: current.agents.length }) };
}
