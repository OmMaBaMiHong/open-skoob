import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, Plus } from "lucide-react";
import { DEFAULT_SOUL_SEQUENCE, SOUL_AUTOMATIC_BOT_WEIGHT, type SoulBotOption, type SoulPreferencesView,
  type SoulSequence } from "../../../../engine-contracts/src/soul";
import { CompanionCover } from "../companion/CompanionCover";
import { CompanionPreferences } from "../companion/CompanionPreferences";
import type { CompanionArtwork } from "../companion/companion-preferences";
import { fetchAgentCards, type GraphAgent } from "../../lib/api";
import { AGENT_MEDIA_CHANGED } from "../../lib/production-api";
import { Button } from "../ui/Button";
import { SoulBlocksPanel } from "./SoulBlocksPanel";
import { SoulBookBindingsPanel } from "./SoulBookBindingsPanel";
import { AgentDossier } from "./AgentDossier";

export type BotPreferenceAction = "enable" | "disable" | "default" | "clear-default";
const sections = [["profile", "桌宠"], ["soul", "灵魂引擎"], ["books", "绑定小说"]] as const;
type BotSection = typeof sections[number][0];

export function BotManagement({ view, sequences, busy, showSequences, onChange }: {
  view: SoulPreferencesView;
  sequences: SoulSequence[];
  busy: boolean;
  showSequences?: () => void;
  onChange: (id: string, action: BotPreferenceAction) => void;
}) {
  const [selected, setSelected] = useState<string>();
  const focusOnReturn = useRef<HTMLButtonElement>(null);
  const lastVisited = useRef<string>(undefined);
  const [cards, setCards] = useState<ReadonlyArray<GraphAgent>>([]);
  const agentUids = JSON.stringify(view.bots.flatMap(bot => bot.subject.namespace === "agent" ? [bot.subject.uid] : []));
  useEffect(() => {
    const uids: string[] = JSON.parse(agentUids);
    setCards([]);
    if (!uids.length) return;
    let request: AbortController | undefined;
    function refresh(event?: Event) {
      if (event && !uids.includes((event as CustomEvent<string>).detail)) return;
      request?.abort();
      const controller = new AbortController();
      request = controller;
      const pages = Array.from({ length: Math.ceil(uids.length / 100) }, (_, index) =>
        fetchAgentCards(undefined, 0, "", controller.signal, undefined, { uids: uids.slice(index * 100, (index + 1) * 100) }));
      void Promise.all(pages).then(result => {
        if (!controller.signal.aborted) setCards(result.flat());
      }).catch(() => { /* Bot controls remain available when the portrait cannot be loaded. */ });
    }
    refresh();
    window.addEventListener(AGENT_MEDIA_CHANGED, refresh);
    return () => { request?.abort(); window.removeEventListener(AGENT_MEDIA_CHANGED, refresh); };
  }, [agentUids]);
  const byUid = new Map(cards.map(card => [card.uid, card]));
  const bots = view.bots.map(bot => {
    const role = bot.subject.namespace === "agent" ? byUid.get(bot.subject.uid) : undefined;
    return role ? { ...bot, name: role.name, group: role.bookTitle ?? bot.group } : bot;
  });
  const selectedBot = bots.find(bot => bot.id === selected);
  useEffect(() => {
    if (selectedBot || !lastVisited.current) return;
    focusOnReturn.current?.focus();
  }, [selectedBot?.id]);

  function coverFor(bot: SoulBotOption) {
    const url = bot.subject.namespace === "agent" ? byUid.get(bot.subject.uid)?.portraitUrl : undefined;
    return url ? { image: url, still: url } : undefined;
  }

  if (selectedBot) {
    const matches = (sequence: SoulSequence) => sequence.id === selectedBot.sequenceId && sequence.version === selectedBot.sequenceVersion;
    return <BotDetail key={selectedBot.id} bot={selectedBot} art={coverFor(selectedBot)}
      sequence={sequences.find(matches) ?? (matches(DEFAULT_SOUL_SEQUENCE) ? DEFAULT_SOUL_SEQUENCE : undefined)}
      isDefault={view.preferences.defaultSubjectId === selectedBot.id} busy={busy}
      onBack={() => setSelected(undefined)} onChange={action => onChange(selectedBot.id, action)} />;
  }

  const duplicateNames = new Set<string>(), seen = new Set<string>();
  for (const bot of bots) {
    if (seen.has(bot.name)) duplicateNames.add(bot.name);
    seen.add(bot.name);
  }

  return <section className="tadm-panel" aria-label="我的 Bot">
    <header className="bot-line bot-heading">
      <h2>我的 Bot</h2>
      {showSequences && <Button size="sm" onClick={showSequences}><Plus size={16} />装配 Bot</Button>}
    </header>
    {bots.length === 0 && <p className="bot-surface bot-empty">暂无 Bot</p>}
    <section className="bot-card-grid" aria-label="已就绪的Bot">
      {bots.map(bot => {
        const isDefault = view.preferences.defaultSubjectId === bot.id;
        const name = duplicateNames.has(bot.name) ? `${bot.name}（${bot.group || bot.id}）` : bot.name;
        return <button key={bot.id} ref={lastVisited.current === bot.id ? focusOnReturn : undefined}
          type="button" className="bot-card bot-surface" aria-label={`查看 ${name}`}
          onClick={() => { lastVisited.current = bot.id; setSelected(bot.id); }}>
          <CompanionCover name={bot.name} art={coverFor(bot)} />
          <span className="bot-card-copy">
            <span className="bot-line"><strong>{name}</strong>
              {isDefault ? <span className="bot-default">默认</span> : <ChevronRight size={16} aria-hidden="true" />}
            </span>
            <span className="bot-meta"><BotStatus enabled={bot.enabled} /> <span aria-hidden="true">·</span> {bot.stageLabel || bot.sequenceName}</span>
          </span>
        </button>;
      })}
    </section>
  </section>;
}

function BotStatus({ enabled }: { enabled: boolean }) {
  return <span className="bot-status" data-enabled={enabled}>{enabled ? "已启用" : "未启用"}</span>;
}

function BotDetail({ bot, art, sequence, isDefault, busy, onBack, onChange }: {
  bot: SoulBotOption;
  art?: CompanionArtwork;
  sequence?: SoulSequence;
  isDefault: boolean;
  busy: boolean;
  onBack: () => void;
  onChange: (action: BotPreferenceAction) => void;
}) {
  const [section, setSection] = useState<BotSection>("profile");
  const [visited, setVisited] = useState<BotSection[]>(["profile"]);
  const [dossier, setDossier] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);

  return <section className="tadm-panel bot-detail" aria-label={`${bot.name}的详情`}>
    {dossier && bot.subject.namespace === "agent" && <AgentDossier uid={bot.subject.uid} name={bot.name} onClose={() => setDossier(false)} />}
    <header className="bot-detail-heading">
      <Button className="bot-back" variant="ghost" size="sm" onClick={onBack}><ArrowLeft size={16} />我的 Bot</Button>
      <section className="bot-hero bot-line">
        <section className="bot-identity">
          <CompanionCover name={bot.name} art={art} />
          <section>
            <h2 ref={heading} tabIndex={-1}>{bot.name}</h2>
            <span className="bot-meta"><BotStatus enabled={bot.enabled} />{isDefault && <span className="bot-default">默认</span>}</span>
          </section>
        </section>
        <section className="bot-actions" aria-label="Bot 状态">
          {bot.subject.namespace === "agent" && <Button size="sm" variant="ghost" onClick={() => setDossier(true)}>角色档案</Button>}
          <Button size="sm" disabled={busy} onClick={() => onChange(isDefault ? "clear-default" : "default")}>
            {isDefault ? "取消默认" : "设为默认"}
          </Button>
          <Button size="sm" disabled={busy} variant={bot.enabled ? "secondary" : "primary"} onClick={() => onChange(bot.enabled ? "disable" : "enable")}>
            {bot.enabled ? "停用" : "启用"}
          </Button>
        </section>
      </section>
    </header>
    <nav className="tadm-tabs bot-detail-nav" aria-label={`${bot.name}的设置分区`}>
      {sections.map(([id, label]) => <button type="button" key={id} aria-current={section === id ? "page" : undefined}
        className={`tadm-tab${section === id ? " is-on" : ""}`} onClick={() => {
          setSection(id);
          if (!visited.includes(id)) setVisited([...visited, id]);
        }}>{label}</button>)}
    </nav>
    <section hidden={section !== "profile"}><CompanionPreferences bot={bot} /></section>
    {visited.includes("soul") && <section className="tadm-panel" hidden={section !== "soul"}>
      <BotEvolution bot={bot} sequence={sequence} />
      <SoulBlocksPanel subject={bot.subject} />
    </section>}
    {visited.includes("books") && <section hidden={section !== "books"}><SoulBookBindingsPanel subjectId={bot.id} /></section>}
  </section>;
}

function BotEvolution({ bot, sequence }: { bot: SoulBotOption; sequence?: SoulSequence }) {
  const [inspected, setInspected] = useState<number>();
  const current = bot.stage ?? 4;
  const stage = sequence?.stages.find(item => item.stage === (inspected ?? current));
  const promotion = bot.promotion;
  const reason = promotion?.source === "plot_weight" ? `达到 ${SOUL_AUTOMATIC_BOT_WEIGHT}% · 自动晋升`
    : promotion?.source === "manual" ? "人工授权" : promotion?.source === "previous" ? "既有授权" : "";
  return <section className="bot-surface bot-evolution" aria-label="进化序列">
    <header className="bot-line">
      <h3>进化序列</h3>
      <span className="bot-meta">{bot.sequenceName} · v{bot.sequenceVersion}
        {promotion?.plotWeight !== undefined && <span>权重 {promotion.plotWeight}%</span>}</span>
    </header>
    {sequence && <ol className="bot-stage-track">
      {sequence.stages.map(item => <li key={item.stage} aria-current={item.stage === current ? "step" : undefined}>
        <button type="button" aria-pressed={item.stage === (inspected ?? current)} onClick={() => setInspected(item.stage)}>
          <span className="bot-stage-dot">{item.stage}</span><strong>{item.label}</strong>
        </button>
        <small>{item.stage === current ? "当前阶段" : item.capability}</small>
      </li>)}
    </ol>}
    <p className="bot-stage-detail" aria-live="polite">
      {[stage?.capability ?? bot.stageLabel, (!stage || stage.stage === current) ? reason : ""].filter(Boolean).join(" · ")}
    </p>
  </section>;
}
