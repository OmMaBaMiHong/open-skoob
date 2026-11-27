import { useEffect, useRef, useState } from "react";
import type { SoulBotOption, SoulPreferences, SoulPreferencesView, SoulSequence, SoulSubjectRef } from "../../../../engine-contracts/src/soul";
import { AUTH_CHANGED_EVENT } from "../../lib/auth-storage";
import { assembleSoulSubject, fetchSoulCatalog, fetchSoulPreferences, fetchSoulSequences, notifySoulPreferencesChanged, saveSoulPreferences, saveSoulSequenceVersion } from "../../lib/soul-api";
import { BotManagement, type BotPreferenceAction } from "./BotManagement";
import { sequenceKey, SoulSequenceSettings } from "./SoulSequenceSettings";

const subjectKey = (subject: SoulSubjectRef) => `${subject.namespace}:${subject.uid}`;

export function PersonalBotSettings({ avatar, section = "bots", showSequences }: {
  avatar?: { uid: string; name: string };
  section?: "bots" | "sequences";
  showSequences?: () => void;
}) {
  const [view, setView] = useState<SoulPreferencesView | null>(null);
  const [catalog, setCatalog] = useState<SoulBotOption[]>([]);
  const [catalogError, setCatalogError] = useState("");
  const [sequences, setSequences] = useState<SoulSequence[]>([]);
  const [editable, setEditable] = useState(false);
  const [selectedSequence, setSelectedSequence] = useState("");
  const [selectedSubject, setSelectedSubject] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sequenceError, setSequenceError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const mutation = useRef<AbortController | null>(null);

  useEffect(() => {
    const reset = () => {
      mutation.current?.abort();
      mutation.current = null;
      setView(null);
      setCatalog([]);
      setCatalogError("");
      setSequences([]);
      setEditable(false);
      setSelectedSequence("");
      setSelectedSubject("");
      setLoading(true);
      setBusy(false);
      setNotice("");
      setRevision(previous => previous + 1);
    };
    window.addEventListener(AUTH_CHANGED_EVENT, reset);
    return () => {
      mutation.current?.abort();
      window.removeEventListener(AUTH_CHANGED_EVENT, reset);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setSequenceError("");
    void fetchSoulPreferences(controller.signal)
      .then(value => {
        if (controller.signal.aborted) return;
        setView(value);
      })
      .catch(cause => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Bot设置暂时无法读取");
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    void fetchSoulSequences(controller.signal)
      .then(value => { if (!controller.signal.aborted) { setSequences(value.sequences); setEditable(value.editable === true); } })
      .catch(cause => {
        if (!controller.signal.aborted) setSequenceError(cause instanceof Error ? cause.message : "序列暂时无法读取");
      });
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    if (section !== "sequences") return;
    const controller = new AbortController();
    void fetchSoulCatalog(controller.signal)
      .then(result => { if (!controller.signal.aborted) { setCatalog(result.bots); setCatalogError(""); } })
      .catch(cause => { if (!controller.signal.aborted) setCatalogError(cause instanceof Error ? cause.message : "小说智能体读取失败"); });
    return () => controller.abort();
  }, [section, revision]);

  const sequence = sequences.find(item => sequenceKey(item) === selectedSequence) ?? sequences[0];
  const ready = new Set(view?.bots.map(bot => subjectKey(bot.subject)));
  const directory = [...(view?.catalog ?? []), ...catalog];
  const groups = new Map(directory.map(bot => [subjectKey(bot.subject), bot.group]));
  const candidates = new Map(directory
    .filter(bot => !ready.has(subjectKey(bot.subject)))
    .map(bot => [subjectKey(bot.subject), { subject: bot.subject, name: bot.name, group: bot.group, stage: bot.stage, promotion: bot.promotion }]));
  if (avatar?.uid) {
    const subject: SoulSubjectRef = { namespace: "user_assistant", uid: avatar.uid };
    if (!ready.has(subjectKey(subject))) candidates.set(subjectKey(subject), { subject, name: avatar.name, group: "创作化身", stage: undefined,
      promotion: { source: "evidence" } });
  }
  for (const bot of view?.bots ?? []) {
    const key = subjectKey(bot.subject);
    candidates.set(key, { subject: bot.subject, name: bot.name, group: groups.get(key) ?? "已装配", stage: bot.stage ?? 4, promotion: bot.promotion });
  }
  const candidate = candidates.get(selectedSubject) ?? candidates.values().next().value;
  const candidateReady = candidate && ready.has(subjectKey(candidate.subject));

  async function update(action: (signal: AbortSignal) => Promise<void>) {
    if (mutation.current) return false;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setNotice("");
    setError("");
    try {
      await action(controller.signal);
      return !controller.signal.aborted;
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "操作失败，请重试");
      return false;
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function changePreference(id: string, action: BotPreferenceAction) {
    if (!view) return;
    const current = view.preferences;
    const next: SoulPreferences = {
      defaultSubjectId: action === "default" ? id
        : action === "clear-default" || (action === "disable" && current.defaultSubjectId === id) ? null
        : current.defaultSubjectId,
      enabledSubjectIds: action === "disable" ? current.enabledSubjectIds.filter(item => item !== id)
        : (action === "enable" || action === "default") && !current.enabledSubjectIds.includes(id) ? [...current.enabledSubjectIds, id]
        : current.enabledSubjectIds,
    };
    void update(async signal => {
      const saved = await saveSoulPreferences(next, signal);
      if (signal.aborted) return;
      setView(saved);
      setNotice("已保存");
      notifySoulPreferencesChanged();
    });
  }

  function assemble(authorizeStageFour?: boolean) {
    if (!candidate || !sequence) return;
    void update(async signal => {
      const assembled = await assembleSoulSubject(candidate.subject, sequence.id, sequence.version, signal, authorizeStageFour);
      if (signal.aborted) return;
      const label = sequence.stages.find(stage => stage.stage === assembled.stage)?.label ?? "待评估";
      const missing = assembled.configuration.missing;
      const authorized = authorizeStageFour === false ? "已撤回授权" : authorizeStageFour === true ? "已保存授权" : label;
      setNotice(`${assembled.name} · ${authorized}${missing.length ? `，待补${missing.join("、")}` : ""}`);
      setCatalog(previous => previous.map(item => subjectKey(item.subject) === subjectKey(assembled.subject)
        ? { ...item, stage: assembled.stage, promotion: assembled.configuration.promotion } : item));
      notifySoulPreferencesChanged();
      const refreshed = await fetchSoulPreferences(signal);
      if (!signal.aborted) {
        setView(refreshed);
      }
    });
  }

  function saveVersion(source: SoulSequence) {
    return update(async signal => {
      const saved = await saveSoulSequenceVersion(source, signal);
      if (signal.aborted) return;
      setSequences(previous => [...previous, saved]);
      setSelectedSequence(sequenceKey(saved));
      setNotice(`已保存 v${saved.version}`);
    });
  }

  if (loading) return <p className="tadm-loading" role="status">正在读取Bot设置…</p>;
  if (!view) return <section className="tadm-panel" aria-label="个人Bot设置">
    <p className="tadm-error" role="alert">{error}</p>
    <button type="button" className="tadm-secondary" onClick={() => setRevision(previous => previous + 1)}>重新读取</button>
  </section>;

  const feedback = <>
    {error && <p className="tadm-error" role="alert">{error}</p>}
    {notice && <p className="tadm-notice" role="status">{notice}</p>}
  </>;

  if (section === "sequences") return <section className="tadm-panel" aria-label="序列设置">
    {sequence && <SoulSequenceSettings key={sequenceKey(sequence)} sequence={sequence} sequences={sequences} editable={editable} busy={busy}
      target={candidate ? subjectKey(candidate.subject) : ""} targets={[...candidates].map(([id, item]) => ({ id, name: item.name, group: item.group }))}
      applyLabel={candidateReady || candidate?.promotion?.source === "plot_weight" ? "应用序列" : "授权第四阶"}
      candidateStatus={candidate ? [
        sequence.stages.find(stage => stage.stage === candidate.stage)?.label ?? "待评估",
        candidate.promotion?.plotWeight === undefined ? "" : `权重 ${candidate.promotion.plotWeight}`,
        candidate.promotion?.source === "plot_weight" ? "自动晋升" : candidate.promotion?.source === "manual" ? "人工授权"
          : candidate.promotion?.source === "previous" ? "既有授权" : "",
      ].filter(Boolean).join(" · ") : undefined}
      onSelect={id => { setSelectedSequence(id); setNotice(""); }} onTarget={setSelectedSubject}
      onApply={() => assemble(candidateReady || candidate?.promotion?.source === "plot_weight" ? undefined : true)}
      onRevoke={candidate?.promotion?.source === "manual" || candidate?.promotion?.source === "previous" || candidate?.promotion?.previousGrant
        ? () => assemble(false) : undefined}
      onSave={saveVersion} />}
    {sequenceError && <p className="tadm-error" role="alert">{sequenceError}</p>}
    {catalogError && <p className="tadm-error" role="alert">{catalogError}<button type="button" className="tadm-secondary" onClick={() => setRevision(value => value + 1)}>重试</button></p>}
    {feedback}
  </section>;

  return <section className="tadm-panel" aria-label="个人Bot管理">
    <BotManagement view={view} sequences={sequences} busy={busy} showSequences={showSequences} onChange={changePreference} />
    {feedback}
  </section>;
}
