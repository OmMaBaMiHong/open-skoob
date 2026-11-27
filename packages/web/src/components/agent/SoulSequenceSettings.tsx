import { useState } from "react";
import type { SoulSequence } from "../../../../engine-contracts/src/soul";

export const sequenceKey = (sequence: SoulSequence) => `${sequence.id}:${sequence.version}`;

export function SoulSequenceSettings({ sequence, sequences, editable, busy, targets, target, applyLabel, candidateStatus, onSelect, onTarget, onApply, onRevoke, onSave }: {
  sequence: SoulSequence;
  sequences: SoulSequence[];
  editable: boolean;
  busy: boolean;
  targets: { id: string; name: string; group?: string }[];
  target: string;
  applyLabel: string;
  candidateStatus?: string;
  onSelect: (id: string) => void;
  onTarget: (id: string) => void;
  onApply: () => void;
  onRevoke?: () => void;
  onSave: (draft: SoulSequence) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<SoulSequence | null>(null);
  const [book, setBook] = useState("");
  const [search, setSearch] = useState("");
  const visible = draft ?? sequence;
  const books = [...new Set(targets.flatMap(item => item.group && item.group !== "已装配" && item.group !== "创作化身" ? [item.group] : []))];
  const visibleTargets = targets.filter(item => (!book || item.group === book) && (!search.trim() || item.name.toLowerCase().includes(search.trim().toLowerCase())));
  const visibleTarget = visibleTargets.find(item => item.id === target);
  const byGroup = new Map<string, typeof targets>();
  for (const item of visibleTargets) {
    const group = item.group ?? "";
    const rows = byGroup.get(group) ?? [];
    rows.push(item);
    byGroup.set(group, rows);
  }
  function patchStage(index: number, patch: Partial<Pick<SoulSequence["stages"][number], "capability" | "growthStrategy">>) {
    if (!draft) return;
    const change = <Stage,>(stage: Stage, at: number) => at === index ? { ...stage, ...patch } : stage;
    const [first, second, third, fourth] = draft.stages;
    setDraft({ ...draft, stages: [change(first, 0), change(second, 1), change(third, 2), change(fourth, 3)] });
  }
  return <section className="tadm-editor" aria-label="序列管理">
    <header className="bot-settings-actions">
      <label className="tadm-field">序列版本<select value={sequenceKey(sequence)} disabled={busy || Boolean(draft)} onChange={event => onSelect(event.target.value)}>
        {sequences.map(item => <option key={sequenceKey(item)} value={sequenceKey(item)}>{item.name} · v{item.version}</option>)}
      </select></label>
      {editable && !draft && <button type="button" className="tadm-secondary" onClick={() => setDraft(sequence)}>新建版本</button>}
    </header>
    {draft && <section className="tadm-fields" aria-label="序列设定">
      <label className="tadm-field">默认性格<textarea rows={2} value={draft.persona} onChange={event => setDraft({ ...draft, persona: event.target.value })} /></label>
      <label className="tadm-field">长期目标<textarea rows={2} value={draft.goal} onChange={event => setDraft({ ...draft, goal: event.target.value })} /></label>
    </section>}
    <ol className="bot-sequence-grid" aria-label={`${visible.name}序列阶段`}>
      {visible.stages.map((stage, index) => <li key={stage.stage}>
        <strong>{stage.label}</strong>
        {draft ? <>
          <label className="tadm-field">能力<input value={stage.capability} onChange={event => patchStage(index, { capability: event.target.value })} /></label>
          <label className="tadm-field">成长策略<textarea rows={3} value={stage.growthStrategy} onChange={event => patchStage(index, { growthStrategy: event.target.value })} /></label>
        </> : <><span>{stage.capability}</span><p>{stage.growthStrategy}</p></>}
      </li>)}
    </ol>
    {draft ? <footer className="tadm-editor-actions">
      <button type="button" className="tadm-save" disabled={busy} onClick={async () => { if (await onSave(draft)) setDraft(null); }}>保存新版本</button>
      <button type="button" className="tadm-secondary" disabled={busy} onClick={() => setDraft(null)}>取消</button>
    </footer> : targets.length > 0 && <section aria-label="小说角色候选">
      <header className="bot-settings-actions">
        <label className="tadm-field">小说<select value={book} onChange={event => setBook(event.target.value)}>
          <option value="">全部小说</option>
          {books.map(title => <option key={title} value={title}>{title}</option>)}
        </select></label>
        <label className="tadm-field">搜索角色<input type="search" value={search} onChange={event => setSearch(event.target.value)} /></label>
      </header>
      <footer className="bot-settings-actions">
      <label className="tadm-field">应用对象<select aria-label="应用对象" value={visibleTarget?.id ?? ""} disabled={busy} onChange={event => onTarget(event.target.value)}>
        {!visibleTarget && <option value="" disabled>{visibleTargets.length ? "选择角色" : "没有匹配角色"}</option>}
        {[...byGroup].map(([group, items]) => {
          const options = items.map(item => <option key={item.id} value={item.id}>{item.name}</option>);
          return group ? <optgroup key={group} label={group}>{options}</optgroup> : options;
        })}
      </select></label>
      <button type="button" className="tadm-save" disabled={busy || !visibleTarget} onClick={onApply}>{applyLabel}</button>
      {onRevoke && visibleTarget && <button type="button" className="tadm-secondary" disabled={busy} onClick={onRevoke}>撤回授权</button>}
      </footer>
      {visibleTarget && candidateStatus && <small>{candidateStatus}</small>}
    </section>}
  </section>;
}
