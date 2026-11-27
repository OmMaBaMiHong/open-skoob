import { useEffect, useRef, useState } from "react";
import { fetchAgentCards, fetchAgentTeamSummaries, type AgentTeamSummary, type GraphAgent } from "../lib/api";
import { AUTH_CHANGED_EVENT } from "../lib/auth-storage";

/** Directory first, then only the selected book's paged member cards. */
export function useComposerTeams(enabled: boolean, query: string, composing = false) {
  const [teams, setTeams] = useState<ReadonlyArray<AgentTeamSummary>>([]);
  const [team, setTeam] = useState<AgentTeamSummary | null>(null);
  const [teamQuery, setTeamQuery] = useState("");
  const bookExperts = enabled && team !== null;
  const [agentCards, setAgentCards] = useState<ReadonlyArray<GraphAgent>>([]);
  const [agentLoading, setAgentLoading] = useState(false);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [agentMore, setAgentMore] = useState(false);
  const [agentRevision, setAgentRevision] = useState(0);
  const agentRequest = useRef(0);
  useEffect(() => {
    const reset = () => { agentRequest.current++; setTeams([]); setAgentCards([]); setTeam(null); directoryRequest.current = null; };
    window.addEventListener(AUTH_CHANGED_EVENT, reset);
    return () => window.removeEventListener(AUTH_CHANGED_EVENT, reset);
  }, []);
  const [directoryRevision, setDirectoryRevision] = useState(0);
  const directoryRequest = useRef<Promise<ReadonlyArray<AgentTeamSummary>> | null>(null);
  useEffect(() => {
    if (!enabled || team || teams.length) return;
    let alive = true;
    setAgentLoading(true); setAgentError(null);
    const request = directoryRequest.current ??= fetchAgentTeamSummaries();
    void request.then(rows => { if (alive && directoryRequest.current === request) setTeams(rows); })
      .catch(e => { if (alive) setAgentError(e instanceof Error ? e.message : "专家团目录读取失败"); })
      .finally(() => { if (directoryRequest.current === request) directoryRequest.current = null; if (alive) setAgentLoading(false); });
    return () => { alive = false; };
  }, [enabled, team, directoryRevision]);
  useEffect(() => {
    const revision = ++agentRequest.current;
    if (!bookExperts) return;
    if (composing) return;
    // 首屏页（无搜索词）不带 signal：fetchJson 的缓存库白名单覆盖 /tianyan/teams/*/members
    // （30s TTL），30 秒内重开菜单直接吃缓存零请求；搜索打字带 signal 保持可中断。
    const searching = query.trim().length > 0;
    const controller = searching ? new AbortController() : null;
    setAgentError(null); setAgentLoading(true); setAgentMore(false);
    const timer = setTimeout(() => {
      const request = fetchAgentCards(team?.bookId, 0, query.trim(), controller?.signal, undefined)
          .then(rows => { if (revision === agentRequest.current) { setAgentCards(rows); setAgentMore(rows.length === 100); } });
      void request.catch(e => { if (!controller?.signal.aborted && revision === agentRequest.current) setAgentError(e instanceof Error ? e.message : "目录读取失败"); })
        .finally(() => { if (revision === agentRequest.current) setAgentLoading(false); });
    }, query.trim() ? 160 : 0);
    return () => { clearTimeout(timer); controller?.abort(); agentRequest.current++; };
  }, [bookExperts, team?.bookId, query, agentRevision, composing]);
  const loadMoreAgents = async () => {
    if (agentLoading) return;
    const revision = agentRequest.current;
    setAgentLoading(true); setAgentError(null);
    try {
      const rows = await fetchAgentCards(team?.bookId, agentCards.length, query.trim(), undefined, undefined);
      if (revision !== agentRequest.current) return;
      setAgentCards(prev => [...prev, ...rows]); setAgentMore(rows.length === 100);
    } catch (e) { if (revision === agentRequest.current) setAgentError(e instanceof Error ? e.message : "成员读取失败"); }
    finally { if (revision === agentRequest.current) setAgentLoading(false); }
  };
  return { teams, team, setTeam, teamQuery, setTeamQuery, bookExperts, agentCards, setAgentCards,
    agentLoading, agentError, setAgentError, agentMore, setAgentRevision, setDirectoryRevision, agentRequest, loadMoreAgents };
}
