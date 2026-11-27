import { useState } from "react";
import { Loader2 } from "lucide-react";
import { agentKindLabel, normalizeAgentKind } from "../../../engine-contracts/src/catalog-classification";
import type { GraphAgent } from "../lib/api";
import { BookAgentProfile } from "./BookAgentProfile";
import { StoryEntityCard } from "./StoryEntityCard";
import { Button } from "./ui/Button";
import { RoleProfileModal } from "./RoleProfile";
import { CreationDirectorySection, CreationDirectoryRow } from "./CreationDirectory";

const CORE_SETTINGS = [
  ["character", "角色智能体"], ["organization", "势力"], ["relations", "关系网"],
  ["location", "地图"], ["artifact", "器物"], ["rule", "世界规则"], ["resource", "资源"],
] as const;

export function bookSettingCategories(agents: readonly GraphAgent[]) {
  const counts = new Map<string, number>();
  for (const agent of agents) {
    const kind = normalizeAgentKind(agent.kind ?? "character");
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [
    ...CORE_SETTINGS.map(([kind, label]) => ({ kind, label, count: counts.get(kind) ?? 0 })),
    ...[...counts].filter(([kind]) => !CORE_SETTINGS.some(([core]) => core === kind))
      .map(([kind, count]) => ({ kind, label: agentKindLabel(kind), count })),
    { kind: "all", label: "全部设定", count: agents.length },
  ];
}

export function BookSettingsNavigation({ agents, loading, error, hasMore, selected, onSelect, onRetry }: {
  agents: readonly GraphAgent[]; loading: boolean; error: string; hasMore?: boolean; selected: string | null;
  onSelect: (kind: string) => void; onRetry: () => void;
}) {
  return <nav aria-label="人物与设定">
    <CreationDirectorySection label="人物与设定" icon="人" description="本书全部角色、势力、关系网与设定档案。">
      {bookSettingCategories(agents).map(category => <CreationDirectoryRow key={category.kind}
        title={category.label} selected={selected === category.kind} onSelect={() => onSelect(category.kind)}
        status={category.kind === "relations" || !selected || (selected !== "all" && selected !== category.kind) ? "查看" : loading || error ? "待同步" : `${category.count}${hasMore ? "+" : ""}`} />)}
      {error && <p role="alert">设定名册未完整读取 <Button size="sm" variant="ghost" onClick={onRetry}>重试</Button></p>}
    </CreationDirectorySection>
  </nav>;
}

export function BookSettingsStage({ kind, agents, loading, error, hasMore, onLoadMore, onRetry }: {
  kind: string; agents: readonly GraphAgent[]; loading: boolean; error: string; hasMore?: boolean; onLoadMore?: () => void; onRetry: () => void;
}) {
  const [selected, setSelected] = useState<GraphAgent | null>(null);
  const category = bookSettingCategories(agents).find(category => category.kind === kind);
  const items = kind === "all" ? agents : agents.filter(agent => normalizeAgentKind(agent.kind ?? "character") === kind);
  return <>
    <div className="dcw-stage-head"><h2>{category?.label ?? agentKindLabel(kind)}</h2><span className="dcw-total">{hasMore ? "已加载 " : ""}{items.length} 条{loading || error ? " · 名册尚未完整读取" : ""}</span></div>
    {loading && <p role="status"><Loader2 size={14} className="spin" />正在读取本书设定…</p>}
    {error && <p role="alert">{error} <Button variant="ghost" onClick={onRetry}>重新读取</Button></p>}
    {!loading && !error && items.length === 0 && <div className="dcw-empty">本书还没有这类设定档案。</div>}
    <div className="dcw-ecards">{items.map(agent => <StoryEntityCard key={agent.uid ?? `${agent.kind}:${agent.name}`}
      name={agent.name} summary={agent.bio || agent.persona} onOpen={() => setSelected(agent)} />)}</div>
    {hasMore && <Button variant="secondary" disabled={loading} onClick={onLoadMore}>加载更多设定</Button>}
    {selected && (selected.uid ? <BookAgentProfile key={selected.uid} uid={selected.uid} name={selected.name} onClose={() => setSelected(null)} />
      : <RoleProfileModal role={{ ...selected }} onClose={() => setSelected(null)} />)}
  </>;
}
