import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { fetchChapterCatalogMode, saveChapterCatalogMode, type ChapterCatalogMode } from "../lib/api";
import type { ModelThinkingControl } from "./ModelPicker";
import { Button } from "./ui/Button";

const modes: ReadonlyArray<{ value: ChapterCatalogMode; label: string }> = [
  { value: "cycle", label: "按小循环生成" },
  { value: "full", label: "先生成全书目录" },
];

const progressionModes = [
  { value: false, label: "逐步确认" },
  { value: true, label: "自动推进" },
];

function CreationSetting<T extends string | boolean>({ name, title, options, value, onChange, disabled, children }: {
  name: string;
  title: string;
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T | null;
  onChange: (value: T) => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const labelId = `${name}-label`;
  const descriptionId = `${name}-description`;
  return <section className="book-creation-setting">
    <strong id={labelId}>{title}</strong>
    <fieldset className="agent-configuration-fields agent-configuration-choices"
      aria-labelledby={labelId} aria-describedby={children ? descriptionId : undefined} disabled={disabled}>
      {options.map(option => <label className="agent-configuration-choice" key={String(option.value)}>
        <input type="radio" name={name} value={String(option.value)} checked={value === option.value}
          onChange={() => onChange(option.value)} />
        <span>{option.label}</span>
      </label>)}
    </fieldset>
    {children && <section id={descriptionId} className="book-creation-setting-feedback">{children}</section>}
  </section>;
}

export function BookCreationSettings({
  bookId, id, onClose, thinking, thinkingAlwaysOn, autoRun, autoRunBusy, autoRunError, onAutoRunChange, simulationFields,
}: {
  bookId: string;
  id?: string;
  onClose: () => void;
  thinking: ModelThinkingControl & { error?: string; reload: () => void };
  thinkingAlwaysOn?: boolean;
  autoRun: boolean;
  autoRunBusy: boolean;
  autoRunError: string;
  onAutoRunChange: (on: boolean) => void;
  simulationFields?: ReactNode;
}) {
  const fieldId = useId();
  const [saved, setSaved] = useState<ChapterCatalogMode | null>(null);
  const [draft, setDraft] = useState<ChapterCatalogMode | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void fetchChapterCatalogMode(bookId, controller.signal).then(mode => {
      if (controller.signal.aborted) return;
      setSaved(mode);
      setDraft(mode);
    }, cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "读取目录设置失败");
    });
    return () => controller.abort();
  }, [bookId, loadAttempt]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || draft === saved || saving) return;
    setSaving(true);
    setError("");
    try {
      await saveChapterCatalogMode(bookId, draft);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存目录设置失败");
    } finally {
      setSaving(false);
    }
  }

  return <section id={id} className={simulationFields === undefined ? "agent-configuration book-creation-settings" : "book-creation-settings is-in-simulation"}>
    <form id={fieldId} aria-label="创作设置" onSubmit={save}>
      <section className="agent-configuration-settings book-creation-settings-fields">
        {simulationFields !== undefined && <h3 className="book-creation-settings-heading">基础配置</h3>}
        <CreationSetting name={`${fieldId}-thinking`} title="模型思考" value={thinking.value} disabled={thinking.disabled}
          onChange={thinking.onChange} options={[
            { value: false, label: thinkingAlwaysOn ? "最低深度" : "关闭" },
            { value: true, label: thinkingAlwaysOn ? "默认深度" : "开启" },
          ]}>
          {thinking.error
            ? <p role="alert">{thinking.error} {thinking.value === null && <Button size="sm" type="button" onClick={thinking.reload}>重新读取思考设置</Button>}</p>
            : thinking.value === null && <p role="status">正在读取思考设置…</p>}
        </CreationSetting>
        <CreationSetting name={`${fieldId}-progression`} title="推进方式" value={autoRun}
          disabled={autoRunBusy} options={progressionModes} onChange={onAutoRunChange}>
          {autoRunError && <p role="alert">{autoRunError}</p>}
        </CreationSetting>
        <CreationSetting name={`${fieldId}-chapter-catalog-mode`} title="目录生成" value={draft} disabled={!draft || saving}
          options={modes} onChange={setDraft}>
          {error ? <p role="alert">{error}</p> : !draft && <p role="status">正在读取目录设置…</p>}
        </CreationSetting>
      </section>
    </form>
    {simulationFields !== undefined && <section className="book-creation-simulation" aria-label="仿真配置">
      <h3 className="book-creation-settings-heading">仿真配置</h3>
      {simulationFields}
    </section>}
    <footer className="agent-configuration-footer">
      <span>目录设置在下次开始「卷与循环」时生效</span>
      <span className="agent-configuration-footer-actions">
        <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={onClose}>{draft === saved ? "关闭" : "取消"}</Button>
        {error && !draft
          ? <Button type="button" size="sm" onClick={() => { setError(""); setLoadAttempt(value => value + 1); }}>重新读取</Button>
          : <Button type="submit" form={fieldId} size="sm" variant="primary" disabled={!draft || draft === saved || saving}>{saving ? "保存中…" : "保存"}</Button>}
      </span>
    </footer>
  </section>;
}
