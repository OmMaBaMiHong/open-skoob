import { useEffect, useState } from "react";
import { fetchJson } from "../lib/api";
import { AUTH_CHANGED_EVENT } from "../lib/auth-storage";
import type { PersonaEvolution, PersonaStage } from "../../../engine-contracts/src/persona-profile";
import type { SoulBotOption } from "../../../engine-contracts/src/soul";
import { usePersonalBots } from "./use-personal-bots";

export interface ComposerPersona {
  name: string;
  summary: string;
  kind: "user" | "role" | "setting";
  evolution: Omit<PersonaEvolution, "stage"> & { stage: PersonaStage | null };
  skillAssetIds: string[];
  disabled?: boolean;
  advisor?: boolean;
  ref: { kind: "persona" | "template-resource" | "template" | "user-agent" | "soul-bot"; id: string };
  bot?: SoulBotOption;
}

export function selectedComposerAdvisor(items: ComposerPersona[], refs: { kind: string; id: string }[], officialPersonaId?: string) {
  if (officialPersonaId) return undefined;
  const selected = [...new Set(refs.map(ref => findComposerPersona(items, ref)).filter(item => item?.advisor))];
  return selected.length === 1 ? selected[0] : undefined;
}

/** 资产身份不随版本改变；显示当前名称，发送仍保留用户选定的完整版本引用。 */
export function findComposerPersona(items: ComposerPersona[], ref: { kind: string; id: string }) {
  const exact = items.find(item => item.ref.kind === ref.kind && item.ref.id === ref.id);
  if (exact || ref.kind !== "template-resource") return exact;
  const identity = /^template-resource:([1-9]\d{0,18}):[1-9]\d*$/.exec(ref.id)?.[1];
  return identity ? items.find(item => item.ref.kind === ref.kind && /^template-resource:([1-9]\d{0,18}):[1-9]\d*$/.exec(item.ref.id)?.[1] === identity) : undefined;
}

/** 同一目录只读短卡；选用继续走原资料引用和技能读取。 */
export function useComposerPersonas(enabled: boolean, botScope?: "enabled" | "ready") {
  const bots = usePersonalBots(enabled && Boolean(botScope));
  const [items, setItems] = useState<ComposerPersona[]>([]);
  const [loading, setLoading] = useState(false), [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const reset = () => { setItems([]); setRevision(n => n + 1); };
    window.addEventListener(AUTH_CHANGED_EVENT, reset);
    return () => window.removeEventListener(AUTH_CHANGED_EVENT, reset);
  }, []);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setLoading(true); setError(null);
    void fetchJson<{ personas: ComposerPersona[] }>("/personas", { cache: "no-store" })
      .then(data => { if (active) setItems(data.personas); })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : "智能体目录读取失败"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [enabled, revision]);
  const available = (bots.view?.bots ?? []).filter(bot => botScope === "ready" || bot.enabled);
  const botItems = available.map<ComposerPersona>(bot => ({
    name: bot.name, summary: `${bot.sequenceName} · ${bot.stageLabel}`,
    kind: bot.subject.namespace === "user_assistant" ? "user" : "role",
    evolution: { stage: 4, missing: [] }, skillAssetIds: [],
    advisor: true, ref: { kind: "soul-bot", id: bot.id }, bot,
  }));
  const readyAvatar = new Set(botScope === "ready" ? available.filter(bot => bot.subject.namespace === "user_assistant").map(bot => bot.subject.uid) : []);
  return {
    items: [...botItems, ...items.filter(item => item.ref.kind !== "user-agent" || !readyAvatar.has(item.ref.id))],
    loading: loading || bots.loading,
    error: error ?? (bots.error ? `Bot目录读取失败：${bots.error}` : null),
  };
}
