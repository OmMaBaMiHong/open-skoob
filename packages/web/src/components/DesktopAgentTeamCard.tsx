import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { RotateCw } from "lucide-react";
import { agentKindLabel, normalizeAgentKind } from "../../../engine-contracts/src/catalog-classification";
import { fetchAgentCards, fetchAgentTeamSummaries, type GraphAgent } from "../lib/api";
import { apiUrl } from "../lib/api-origin";
import { AUTH_CHANGED_EVENT, readAuth } from "../lib/auth-storage";
import { hueOf } from "../lib/sim-theater";
import { uiShellHref } from "../lib/ui-shell";
import { bookTeamOf, SIX_MASTER_TEAM, type ExpertTeam } from "../types/teams";
import { agentTypeOf } from "../types/experts";
import { AgentAvatar } from "./simulation/AgentAvatar";
import { LiquidSurface } from "./LiquidSurface";
import { DesktopCapabilityHeading } from "./DesktopCapabilityHeading";
import { Button } from "./ui/Button";
import { DesktopDeskArtwork, type DeskArtworkKind } from "./DesktopDeskArtwork";
import { DesktopDeskActionLink, DesktopDeskBrowseLink } from "./DesktopDeskAction";

const TYPE_ARTWORK: Readonly<Record<string, DeskArtworkKind>> = { protagonist: "protagonist", antagonist: "antagonist", ally_mentor: "ally" };
const KIND_ARTWORK: Readonly<Record<string, DeskArtworkKind>> = { organization: "relations", faction: "relations", artifact: "template", resource: "template", ability: "rules", concept: "rules", rule: "rules", location: "plot", event: "plot" };

function memberArtwork(agent?: GraphAgent): DeskArtworkKind | undefined {
  const kind = normalizeAgentKind(agent?.kind ?? "");
  return kind && kind !== "character" ? KIND_ARTWORK[kind] : TYPE_ARTWORK[agentTypeOf(agent?.agentType ?? "").typeId];
}

/** The home preview uses the same teams, roster and avatar fallback as the directory. */
export function DesktopAgentTeamCard({ onTeamName }: { onTeamName?: (name: string) => void }) {
  const { search } = useLocation();
  const [revision, setRevision] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [teamIndex, setTeamIndex] = useState(() => { try { return Number(sessionStorage.getItem("skoob.desktop-team-index") ?? 0) || 0; } catch { return 0; } });
  const [teamTotal, setTeamTotal] = useState(1);
  const nextTeam = () => {
    const next = (teamIndex + 1) % Math.max(1, teamTotal);
    setTeamIndex(next);
    try { sessionStorage.setItem("skoob.desktop-team-index", String(next)); } catch { /* 可选偏好 */ }
  };
  const [state, setState] = useState<{ team: ExpertTeam | null; roster: readonly GraphAgent[]; count: number; loading: boolean; error: string | null }>({ team: null, roster: [], count: 0, loading: true, error: null });
  useEffect(() => {
    const changed = () => { setState({ team: null, roster: [], count: 0, loading: true, error: null }); setRevision(value => value + 1); };
    window.addEventListener(AUTH_CHANGED_EVENT, changed);
    return () => window.removeEventListener(AUTH_CHANGED_EVENT, changed);
  }, []);
  useEffect(() => {
    let active = true;
    setState({ team: null, roster: [], count: 0, loading: true, error: null });
    const load = async () => {
      // The built-in writing team is a real shared capability, also available to guests.
      // 作品专家团 + 内置六师轮换：「换一个」在它们之间循环
      const teams = readAuth() ? (await fetchAgentTeamSummaries()).filter(team => team.agentCount > 0) : [];
      if (active) setTeamTotal(teams.length + 1);
      const summary = teams[teamIndex % (teams.length + 1)];
      if (!summary) return { team: SIX_MASTER_TEAM, roster: [], count: SIX_MASTER_TEAM.members.length };
      const roster = await fetchAgentCards(summary.bookId);
      if (!roster.length) throw new Error("这支专家团的成员暂时未能读取");
      return { team: bookTeamOf(summary.bookId, summary.title, roster), roster, count: summary.agentCount };
    };
    void load().then(data => { if (active) setState({ ...data, loading: false, error: null }); })
      .catch(error => { if (active) setState({ team: SIX_MASTER_TEAM, roster: [], count: SIX_MASTER_TEAM.members.length, loading: false, error: error instanceof Error ? error.message : "专家团暂时未能加载" }); });
    return () => { active = false; };
  }, [revision, attempt, teamIndex]);
  useEffect(() => { onTeamName?.(state.team?.name ?? ""); }, [state.team?.name, onTeamName]);
  const teamHref = state.team ? uiShellHref(`/agents?team=${encodeURIComponent(state.team.id)}`, search) : uiShellHref("/agents", search);
  // Keep the directory's complete first page (up to 100), including non-character agents.
  // Pair by source position, not name: two distinct entities can share a name.
  const members = state.team?.members.map((member, index) => ({ member, agent: state.roster[index] })) ?? [];
  const featured = ["protagonist", "antagonist", "ally_mentor"].flatMap(type => {
    const match = members.find(({ agent }) => agent && normalizeAgentKind(agent.kind ?? "character") === "character" && agentTypeOf(agent.agentType).typeId === type);
    return match ? [match] : [];
  });
  const shownMembers = [...featured, ...members.filter(member => !featured.includes(member))];
  const scope = state.roster[0]?.sourceScope;
  return <LiquidSurface active={false} className="desk-capability desk-agents">
    <DesktopCapabilityHeading artwork="team" title="智能体" subtitle="找一位故事搭档"
      action={teamTotal > 1 ? <Button variant="ghost" size="sm" className="desk-refresh" onClick={nextTeam} disabled={state.loading} aria-label="换一个专家团"><RotateCw size={18} />换一个</Button> : undefined} />
    {state.team ? <>
      <div className="desk-team-panel"><h3>{state.team.name}</h3>
        <p className="desk-team-source">{state.team.kind === "book" ? `${state.count} 个智能体` : `${state.count} 位师傅 · 分工协作`}{scope?.analyzedChapters != null && ` · 已分析 ${scope.analyzedChapters} 章`}{members.length < state.count && ` · 已加载 ${members.length} 个`}</p>
        <div className="desk-team-members" role="region" aria-label={`${state.team.name}成员`} tabIndex={0}>{shownMembers.map(({ member, agent }) => {
        const artwork = memberArtwork(agent);
        const role = agent && normalizeAgentKind(agent.kind ?? "character") !== "character" ? agentKindLabel(agent.kind) : member.role;
        return <Link key={agent?.uid ?? `${agent?.kind ?? "builtin"}:${member.name}`} to={teamHref} aria-label={`查看${member.name}所在的${state.team!.name}`} title={`${member.name} · ${role}`}>
          <AgentAvatar name={member.name} hue={hueOf(member.name)} agentType={agent?.agentType} portraitUrl={agent?.portraitUrl ? apiUrl(agent.portraitUrl) : undefined} size="lg" roleIllustration={artwork ? <DesktopDeskArtwork kind={artwork} /> : undefined} />
          <strong>{member.name}</strong><span>{role}</span>
        </Link>;
      })}</div><p className="desk-role-note">无画像时显示类型示意</p></div>
      {state.error && <button type="button" className="desk-team-retry" onClick={() => setAttempt(value => value + 1)}>作品专家团暂未加载 · 重试</button>}
    </> : <div className="desk-preview-state" role={state.error ? "alert" : "status"}><p>{state.loading ? "正在读取专家团…" : "专家团暂时未能加载"}</p>{state.error && <Button variant="secondary" size="sm" className="desk-text-action" onClick={() => setAttempt(value => value + 1)}><RotateCw size={18} />重新加载专家团</Button>}</div>}
    <div className="desk-agent-actions"><DesktopDeskActionLink artwork="team" to={teamHref}>{state.team ? "查看专家团" : "挑选智能体"}</DesktopDeskActionLink><DesktopDeskBrowseLink to={uiShellHref("/agents", search)}>全部智能体</DesktopDeskBrowseLink></div>
  </LiquidSurface>;
}
