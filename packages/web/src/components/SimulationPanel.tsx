import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Pause, Play, Sparkle } from "lucide-react";
import type { SimulationConfigStage, SimulationSettings, SimulationSettingsPatch } from "../lib/api";
import { SIM_ACTION_LABELS, type SimRun } from "../lib/sim-feed";

import { AgentConfigurationPanel } from "./agent/AgentConfigurationPanel";
import { Button } from "./ui/Button";
import { AgentParticipantSelector } from "./agent/AgentParticipantSelector";

const SIM_CONFIG_LABELS: Record<SimulationConfigStage, string> = {
  worldview: "世界观", outline: "全书大纲", chapterPlan: "卷与循环", volume: "卷前增量", chapterWrite: "章节正文", simulate: "基础仿真",
};

/** 创作图谱也会在快速直出中生成；图谱存在不代表运行过仿真。 */
export function shouldShowSimulation(strategy: "fast" | "simulate" | null, runs: ReadonlyArray<SimRun>): boolean {
  return strategy === "simulate" || runs.length > 0;
}

export function SimulationPanel({ stage, label, runs, running, compact, settings, saving, error, onSave, onReload, creationSettings }: {
  readonly stage: SimulationConfigStage;
  readonly label: string;
  readonly runs: ReadonlyArray<SimRun>;
  readonly running: boolean;
  readonly compact: boolean;
  readonly settings: SimulationSettings | null;
  readonly saving: boolean;
  readonly error: string;
  readonly onSave: (patch: SimulationSettingsPatch) => void;
  readonly onReload: () => void;
  readonly creationSettings?: {
    open: boolean;
    onToggle: () => void;
    render: (simulationFields: ReactNode) => ReactNode;
  };
}) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [recordsOpen, setRecordsOpen] = useState(false);
  const enabled = settings?.enabled ?? settings?.stages[stage]?.enabled !== false;
  const latest = runs.at(-1);
  const rounds = Math.max(0, ...(latest?.rounds.map(r => r.round + 1) ?? []));
  const target = settings?.stages[stage]?.rounds ?? 0;
  const live = running && enabled && !compact;
  const showRecords = (live || recordsOpen) && runs.length > 0;
  const counts = new Map<string, number>();
  let speeches = 0;
  for (const run of runs) for (const round of run.rounds) for (const action of round.actions) {
    counts.set(action.agent, (counts.get(action.agent) ?? 0) + 1); speeches++;
  }
  const simulationFields = settings
    ? <SimSettingsCard stage={stage} settings={settings} saving={saving} onSave={onSave} />
    : !error && <div className="wb-sim-notice" role="status">正在加载仿真设置…</div>;
  return (
    <AgentConfigurationPanel className="wb-simfeed wb-simstage" id="wb-sim-feed" ariaLabel={`${label}仿真模拟`} running={live}
        open={creationSettings?.open ?? settingsOpen}
        onToggle={creationSettings?.onToggle ?? (() => setSettingsOpen(value => !value))}
        label={creationSettings ? "创作设置" : "仿真设置"}
        settings={creationSettings ? creationSettings.render(simulationFields) : simulationFields}
        title={<><Sparkle size="1em" className="spark" aria-hidden />仿真模拟 · {label}</>} summary={<>
        <span className={`wb-sim-cast${live ? " is-running" : ""}`}>
          {[...counts.entries()].sort((a,b) => b[1]-a[1]).slice(0,5).map(([name]) => <span key={name} className="av" title={name} style={{ background: simAvatarColor(name) }}>{name.slice(0,1)}</span>)}
          {speeches > 0 && <span className="cast-more">{counts.size} 位参演 · {speeches} 条发言</span>}
        </span>
        <span className="wb-sim-rounds">
          {target > 0 && <><span className="bar" aria-hidden><i style={{ width: `${Math.min(100, rounds / target * 100)}%` }} /></span><span className="num">已记录 {rounds}/{target} 轮</span></>}
        </span></>} actions={
          <Button size="sm" pill variant={enabled ? "primary" : "secondary"} className={enabled ? "btn-pause" : "btn-resume"} disabled={saving || !settings}
            onClick={() => onSave({ enabled: !enabled })}>
            {enabled ? <Pause size={13} /> : <Play size={13} />}{saving ? "保存中…" : enabled ? "暂停仿真 · 快速直出" : "开启后续仿真"}
          </Button>}>
      {error && <div className="wb-sim-notice" role="alert">{error} <button type="button" onClick={onReload} disabled={saving}>重新加载</button></div>}
      {!enabled && <div className="wb-sim-notice" role="status">仿真已暂停，创作继续；若本轮还在执行，会在本轮结束后停止。已有记录保留。</div>}
      {runs.length > 0 ? <>
        <button type="button" className="wb-sim-record-toggle" onClick={() => setRecordsOpen(v => !v)} aria-expanded={showRecords} disabled={live}>
          <ChevronDown size={13} />{showRecords ? "仿真记录" : "展开仿真记录"} · {runs.reduce((n,r) => n+r.rounds.length,0)} 轮
        </button>
        {showRecords && runs.map((run, i) => <SimRunBlock key={run.key} run={run} ordinal={i+1} total={runs.length} defaultOpen={i === runs.length-1} live={live && i === runs.length-1} />)}
      </> : <div className="wb-sim-notice">{stage === "worldview" ? "本步整理世界观，当前流程在大纲前启动仿真。可在设置中调整各步参数。" : "本步尚无仿真记录，可先配置轮次与参演角色。"}</div>}
    </AgentConfigurationPanel>
  );
}

function shortAgentName(name: string): string {
  const cut = name.split(/[:：]/)[0]?.trim();
  return cut && cut.length > 0 ? cut : name;
}

/** 时间戳 → HH:MM（0 = 老数据没记时间，不显示）。 */
function clockOf(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function SimRunBlock({
  run, ordinal, total, defaultOpen, live,
}: {
  readonly run: SimRun;
  readonly ordinal: number;
  readonly total: number;
  readonly defaultOpen: boolean;
  readonly live: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // 参与者：按发言数排序，一眼看到这场仿真谁在被推演。
  const participants = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of run.rounds) for (const a of r.actions) counts.set(a.agent, (counts.get(a.agent) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [run]);
  const speeches = useMemo(
    () => run.rounds.reduce((sum, r) => sum + r.actions.length, 0),
    [run],
  );
  // 新一轮进来时滚到底（用户往上翻时不抢滚动条）。
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !open) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [run, open]);
  const clock = clockOf(run.startedAt);
  return (
    <div className={`wb-simrun ${open ? "is-open" : ""}`}>
      <button className="wb-simrun-head" onClick={() => setOpen((v) => !v)}>
        <ChevronDown size={13} className={open ? "is-open" : ""} />
        <span className="wb-simrun-name">
          {run.chapter !== null ? `第 ${run.chapter} 章预演` : total > 1 ? `第 ${ordinal} 次推演` : "本步推演"}
        </span>
        <span className="wb-simrun-meta">
          {run.rounds.length} 轮 · {participants.length} 个智能体 · {speeches} 条发言
          {clock && ` · ${clock}`}
        </span>
        {live && <span className="wb-simrun-live">进行中</span>}
      </button>
      {open && (
        <>
          <div className="wb-simfeed-participants">
            {participants.map(([name, count]) => (
              <span key={name} className="wb-simfeed-chip" title={`${name}：${count} 次发言`}>
                {shortAgentName(name)}<i>{count}</i>
              </span>
            ))}
          </div>
          <div className="wb-simfeed-body" ref={bodyRef}>
            {run.rounds.map((r) => (
              <div key={r.id} className="wb-simfeed-round">
                <div className="wb-simfeed-round-no">第 {r.round + 1} 轮</div>
                {r.actions.map((a, i) => (
                  <div key={`${r.id}-${i}`} className="wb-simfeed-line">
                    <span className="wb-simfeed-agent" title={a.agent}>{shortAgentName(a.agent)}</span>
                    <span className="wb-simfeed-type">{SIM_ACTION_LABELS[a.type] ?? "发言"}</span>
                    <span className="wb-simfeed-content">{a.content}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

const SIM_AVATAR_COLORS = ["var(--sim-avatar-orange)", "var(--sim-avatar-gold)", "var(--sim-avatar-violet)", "var(--sim-avatar-green)", "var(--sim-avatar-blue)", "var(--sim-avatar-rose)"];
const simAvatarColor = (name: string) => SIM_AVATAR_COLORS[[...name].reduce((s, ch) => s + ch.charCodeAt(0), 0) % SIM_AVATAR_COLORS.length];
const SIM_ROUND_OPTIONS = Array.from({ length: 23 }, (_, i) => i + 2);
const SIM_PLATFORM_LABELS: Record<string, string> = { reddit: "讨论场 reddit", twitter: "舆情场 twitter", weibo: "热榜场 weibo" };

/** 仿真设置卡：总开关 / 预演轮次 / 参与智能体(可搜) / 仿真方式——写书级 algorithm_configs。 */
function SimSettingsCard({ stage, settings, saving, onSave }: {
  readonly stage: SimulationConfigStage;
  readonly settings: SimulationSettings;
  readonly saving: boolean;
  readonly onSave: (patch: SimulationSettingsPatch) => void;
}) {
  const [selectedStage, setSelectedStage] = useState(stage);
  const current = settings.stages[selectedStage];
  const enabled = settings.enabled ?? current?.enabled !== false;
  const roster = settings.roster ?? [];
  // 展示勾选态：cast 为空 = 全员参演（全部勾上）；过滤只影响展示不影响已存名单。
  const effective = settings.cast.length === 0 ? roster.map(r => r.name) : settings.cast;
  return (
    <div className="wb-sim-settings">
      <div className="row">
        <b>仿真模拟</b>
        <label className="switch">
          <input type="checkbox" aria-label="本书仿真总开关" checked={enabled} disabled={saving}
            onChange={e => onSave({ enabled: e.currentTarget.checked })} />
          <span>{enabled ? "开 · 本书各步按配置仿真" : "关 · 本轮结束后继续创作，已有记录保留"}</span>
        </label>
      </div>
      <div className="row">
        <b>配置步骤</b>
        <select aria-label="配置仿真步骤" value={selectedStage} onChange={e => setSelectedStage(e.currentTarget.value as SimulationConfigStage)}>
          {Object.entries(SIM_CONFIG_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </div>
      <div className="row">
        <b>{SIM_CONFIG_LABELS[selectedStage]}轮次</b>
        <select aria-label="仿真轮次" value={current?.rounds ?? 6} disabled={saving || !enabled}
          onChange={e => onSave({ stage: selectedStage, rounds: Number(e.currentTarget.value) })}>
          {current && !SIM_ROUND_OPTIONS.includes(current.rounds) && <option value={current.rounds}>{current.rounds}（当前默认）</option>}
          {SIM_ROUND_OPTIONS.map(n => <option key={n} value={n}>{n}</option>)}
        </select>
        <span className="hint">可设 2–24 轮；轮次、方式和参演名单在下一场仿真生效</span>
      </div>
      <div className="row">
        <b>仿真方式</b>
        {Object.entries(SIM_PLATFORM_LABELS).map(([p, label]) => (
          <label key={p} className={`chip${(current?.platform ?? "reddit") === p ? " on" : ""}`}>
            <input type="radio" name={`wb-sim-platform-${selectedStage}`} checked={(current?.platform ?? "reddit") === p} disabled={saving || !enabled}
              onChange={() => onSave({ stage: selectedStage, platform: p })} />
            {label}
          </label>
        ))}
      </div>
      <div className="row col">
        <b>参与智能体 <span className="hint">（本书共用；至少保留一位，全选 = 全员下场）</span></b>
        <AgentParticipantSelector entries={roster.map(entry => ({ id: entry.name,name: entry.name,meta: `权重 ${entry.weight}` }))} selected={effective} disabled={saving || !enabled} minimum={1}
          onChange={next => onSave({ cast: next.length===roster.length ? [] : next })} empty="本书图谱还没有智能体档案——完成世界观/拆书后可筛。" />
      </div>
      {saving && <div className="hint">保存中…</div>}
    </div>
  );
}

