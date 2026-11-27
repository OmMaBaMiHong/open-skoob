import { useEffect, useRef, useState } from "react";
import { Headphones, Pencil, Play, RotateCcw, Search, Square, Trash2, Upload } from "lucide-react";
import {
  getProductionVoiceTemplate, importProductionVoiceTemplate, listProductionVoiceTemplates, playProductionVoice, playVoiceUrl,
  saveProductionVoiceTemplate, setProductionVoiceTemplateDeleted,
  type ProductionVoiceSelection, type ProductionVoiceTemplateView,
} from "../../lib/production-voice-templates-api";
import { Button } from "../ui/Button";
import { ProductionLibraryDialog } from "./ProductionLibraryDialog";
import "../../styles/production-voice-library.css";

type Scope = "mine" | "public" | "trash";
type Pages = Partial<Record<Scope, string | undefined>>;
const languages = [["zh", "普通话"], ["yue", "粤语"], ["en", "英语"], ["ja", "日语"], ["ko", "韩语"]] as const;
const voiceKey = (voice: ProductionVoiceSelection) => `${voice.assetId}|${voice.version}`;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

function VoiceDirectory({ ownerId, picker, allowRecording = true }: {
  ownerId: string; allowRecording?: boolean;
  picker?: { value: string; onChange(voice: ProductionVoiceSelection): void };
}) {
  const [scope, setScope] = useState<"all" | Scope>("all");
  const [search, setSearch] = useState("");
  const [language, setLanguage] = useState("");
  const [items, setItems] = useState<ProductionVoiceTemplateView[]>([]);
  const [pages, setPages] = useState<Pages>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [previewError, setPreviewError] = useState("");
  const [playing, setPlaying] = useState("");
  const [editing, setEditing] = useState<ProductionVoiceTemplateView>();
  const [operation, setOperation] = useState("");
  const [actionError, setActionError] = useState("");
  const [revision, setRevision] = useState(0);
  const requests = useRef<AbortController | null>(null);
  const preview = useRef<AbortController | null>(null);

  async function load(next: Pages, signal: AbortSignal, append: boolean) {
    setLoading(true);
    setError("");
    const scopes = Object.keys(next) as Scope[];
    const results = await Promise.allSettled(scopes.map(item =>
      listProductionVoiceTemplates({ scope: item, search, language, cursor: next[item] }, signal)));
    if (signal.aborted) return;
    const added: ProductionVoiceTemplateView[] = [];
    const cursors: Pages = {};
    const errors: string[] = [];
    results.forEach((result, index) => {
      const item = scopes[index]!;
      if (result.status === "fulfilled") {
        added.push(...result.value.items);
        if (result.value.nextCursor) cursors[item] = result.value.nextCursor;
      } else {
        cursors[item] = next[item];
        errors.push(errorMessage(result.reason));
      }
    });
    setItems(current => [...new Map([...(append ? current : []), ...added].map(item => [voiceKey(item), item])).values()]);
    setPages(cursors);
    setError([...new Set(errors)].join("，"));
    setLoading(false);
  }

  useEffect(() => {
    const request = new AbortController();
    requests.current = request;
    const next: Pages = {};
    if (scope === "trash") next.trash = undefined;
    else {
      if (scope !== "public" && ownerId !== "anonymous") next.mine = undefined;
      if (scope !== "mine") next.public = undefined;
    }
    void load(next, request.signal, false);
    return () => request.abort();
  }, [scope, search, language, ownerId, revision]);
  useEffect(() => () => preview.current?.abort(), [ownerId]);

  async function audition(voice: ProductionVoiceTemplateView) {
    preview.current?.abort();
    if (playing === voiceKey(voice)) {
      setPlaying("");
      return;
    }
    const request = new AbortController();
    preview.current = request;
    setPlaying(voiceKey(voice));
    setPreviewError("");
    try {
      const recording = voice.recordings.find(item => item.url)?.url;
      if (voice.speakable) await playProductionVoice(voice, "哎，你回来啦！等一下……你听，门外好像有人。别怕，我陪你过去看看。", request.signal);
      else if (recording) await playVoiceUrl(recording, request.signal);
    } catch (cause) {
      if (!request.signal.aborted) setPreviewError(errorMessage(cause));
    } finally {
      if (preview.current === request) setPlaying("");
    }
  }

  async function manage(voice: ProductionVoiceTemplateView, action: "edit" | "delete" | "restore") {
    setOperation(voice.assetId);
    setActionError("");
    try {
      if (action === "edit") {
        const { template } = await getProductionVoiceTemplate(voice.assetId);
        setEditing(template);
        return;
      }
      await setProductionVoiceTemplateDeleted(voice.assetId, action === "delete");
      if (playing === voiceKey(voice)) {
        preview.current?.abort();
        setPlaying("");
      }
      setItems(current => current.filter(item => item.assetId !== voice.assetId));
      setRevision(value => value + 1);
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setOperation("");
    }
  }

  return <section className="production-voices" aria-label="音色库">
    <section className="production-voices__toolbar" aria-label="音色筛选">
      {ownerId !== "anonymous" && <nav className="production-voices__filters" aria-label="音色来源">
        {([["all", "全部"], ["public", "公开音色"], ["mine", "我的音色"], ["trash", "已删除"]] as const)
          .filter(([value]) => !picker || value !== "trash").map(([value, label]) =>
          <Button type="button" key={value} size="sm" variant={scope === value ? "secondary" : "ghost"} aria-pressed={scope === value}
            onClick={() => { if (scope !== value) { setItems([]); setScope(value); } }}>{label}</Button>)}
      </nav>}
      <label className="production-library-search"><Search size={16} /><input aria-label="搜索音色" placeholder="搜索音色" value={search} onChange={event => setSearch(event.currentTarget.value)} /></label>
      <select aria-label="音色语言" value={language} onChange={event => setLanguage(event.currentTarget.value)}>
        <option value="">全部语言</option>
        {languages.map(([id, title]) => <option key={id} value={id}>{title}</option>)}
      </select>
    </section>
    <ul className="production-voices__list">
      {items.map(voice => {
        const key = voiceKey(voice);
        const active = playing === key;
        const recording = voice.recordings.some(item => item.url);
        const source = voice.recordings.find(item => item.source.kind === "agent_media")?.source;
        const preset = voice.providers.find(provider => provider.service === "local-kokoro" || provider.service === "local-qwen");
        const selectable = voice.speakable || allowRecording;
        return <li key={key} className="production-voices__row" data-voice-id={voice.assetId}>
          <Headphones size={22} aria-hidden="true" />
          <section className="production-voices__name">
            <header className="production-voices__identification">
              <strong title={voice.recordings[0]?.fileName}>{voice.title}</strong>
              {!picker && voice.isOwner && (scope === "trash"
                ? <Button variant="ghost" size="sm" disabled={!!operation} aria-label={`恢复 ${voice.title}`} onClick={() => void manage(voice, "restore")}>
                  <RotateCcw size={15} />恢复
                </Button>
                : <nav className="production-voices__actions" aria-label={`管理 ${voice.title}`}>
                  <Button variant="ghost" size="sm" disabled={!!operation} title="编辑音色" aria-label={`编辑 ${voice.title}`} onClick={() => void manage(voice, "edit")}><Pencil size={15} /></Button>
                  <Button variant="ghost" size="sm" disabled={!!operation} title="删除音色" aria-label={`删除 ${voice.title}`} onClick={() => void manage(voice, "delete")}><Trash2 size={15} /></Button>
                </nav>)}
            </header>
            <small>{languages.find(([id]) => id === voice.language)?.[1] ?? voice.language} · v{voice.version} · {preset ? (preset.service === "local-qwen" ? "Qwen3-TTS" : "Kokoro · 低占用") : voice.isOwner ? "我的音色" : "公开音色"}{recording && !voice.speakable ? " · 参考录音" : ""}</small>
          </section>
          {(voice.speakable || recording) && <Button type="button" variant="ghost" size="sm" disabled={ownerId === "anonymous" && voice.speakable}
            aria-label={`${active ? "停止" : voice.speakable ? "试听" : "试听录音"} ${voice.title}`} onClick={() => void audition(voice)}>
            {active ? <Square size={15} /> : <Play size={15} />}{active ? "停止" : voice.speakable ? "试听" : "试听录音"}
          </Button>}
          {picker && <Button type="button" variant={picker.value === key ? "primary" : "secondary"} size="sm"
            aria-pressed={picker.value === key} disabled={!selectable}
            onClick={() => picker.onChange({ assetId: voice.assetId, version: voice.version, title: voice.title })}>
            {picker.value === key ? "已选" : selectable ? "选择" : "未接入合成"}
          </Button>}
        </li>;
      })}
    </ul>
    {loading && <p role="status">正在读取音色…</p>}
    {!loading && !items.length && !error && <p role="status">暂无匹配音色</p>}
    {(error || previewError || actionError) && <p role="alert" className="production-library-error">{[error, previewError, actionError].filter(Boolean).join("，")}</p>}
    {!!Object.keys(pages).length && <Button type="button" variant="secondary" disabled={loading}
      onClick={() => { const signal = requests.current?.signal; if (signal) void load(pages, signal, true); }}>
      {error ? "重试" : "更多音色"}
    </Button>}
    {editing && <VoiceEditDialog voice={editing} onClose={() => setEditing(undefined)} onSaved={() => {
      setEditing(undefined);
      setRevision(value => value + 1);
    }} />}
  </section>;
}

function VoiceEditDialog({ voice, onClose, onSaved }: { voice: ProductionVoiceTemplateView; onClose(): void; onSaved(): void }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function submit(form: HTMLFormElement) {
    const fields = new FormData(form);
    setSaving(true);
    setError("");
    try {
      await saveProductionVoiceTemplate({ baseVersion: voice.version, template: {
        title: String(fields.get("name")).trim(), summary: String(fields.get("summary")), language: String(fields.get("language")),
        tags: voice.tags, creationDomains: voice.creationDomains, applicationScenes: voice.applicationScenes,
        references: voice.references, providers: voice.providers, provenance: voice.provenance,
      } }, voice.assetId);
      onSaved();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setSaving(false); }
  }

  return <ProductionLibraryDialog title="编辑音色" onClose={onClose} onSubmit={form => void submit(form)} pending={saving} error={error}>
    <section>
      <label className="production-field"><span>音色名称</span><input name="name" defaultValue={voice.title} required /></label>
      <label className="production-field"><span>语言</span><select name="language" defaultValue={voice.language}>
        <option value="">未设置</option>
        {voice.language && !languages.some(([id]) => id === voice.language) && <option value={voice.language}>{voice.language}</option>}
        {languages.map(([id, title]) => <option key={id} value={id}>{title}</option>)}
      </select></label>
      <label className="production-field"><span>简介</span><textarea name="summary" defaultValue={voice.summary} /></label>
    </section>
  </ProductionLibraryDialog>;
}

function VoiceImportDialog({ onClose, onImported }: { onClose(): void; onImported(template: ProductionVoiceTemplateView): void }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [file, setFile] = useState<File>();
  async function submit(form: HTMLFormElement) {
    if (!file) return;
    const data = new FormData(form);
    setSaving(true);
    setError("");
    try {
      const { template } = await importProductionVoiceTemplate(data);
      onImported(template);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setSaving(false); }
  }
  return <ProductionLibraryDialog title="导入音色" onClose={onClose} onSubmit={form => void submit(form)}
      pending={saving} error={error} submitLabel="导入" submitDisabled={!file}>
      <section>
        <label className="production-field"><span>Voicebox 档案或参考录音</span>
          <input name="file" type="file" required accept=".zip,.wav,.mp3,.m4a,.ogg,.flac"
            onChange={event => setFile(event.currentTarget.files?.[0])} />
        </label>
        {file && !file.name.toLowerCase().endsWith(".zip") && <>
          <label className="production-field"><span>音色名称</span><input name="name" placeholder={file.name.replace(/\.[^.]+$/u, "")} /></label>
          <label className="production-field"><span>语言</span><select name="language" defaultValue="zh">{languages.map(([id, title]) => <option key={id} value={id}>{title}</option>)}</select></label>
          <label className="production-field"><span>参考录音文稿</span><textarea name="transcript" /></label>
        </>}
      </section>
    </ProductionLibraryDialog>;
}

export function ProductionVoiceLibrary({ ownerId }: { ownerId: string }) {
  const [importing, setImporting] = useState(false);
  const [revision, setRevision] = useState(0);
  return <section aria-label="音色目录">
    {ownerId !== "anonymous" && <Button variant="secondary" onClick={() => setImporting(true)}><Upload size={16} />导入音色</Button>}
    <VoiceDirectory key={revision} ownerId={ownerId} />
    {importing && <VoiceImportDialog onClose={() => setImporting(false)} onImported={() => {
      setRevision(value => value + 1);
      setImporting(false);
    }} />}
  </section>;
}

export function ProductionVoicePicker({ ownerId, title, value, onChange, onClose, allowRecording, clearLabel }: {
  ownerId: string; title: string; value: string; onChange(value?: ProductionVoiceSelection): void;
  onClose(): void; allowRecording?: boolean; clearLabel?: string;
}) {
  const [selected, setSelected] = useState<ProductionVoiceSelection | undefined>();
  const [importing, setImporting] = useState(false);
  function clear() {
    onChange(undefined);
    onClose();
  }
  if (importing) return <VoiceImportDialog onClose={() => setImporting(false)} onImported={template => {
    if (allowRecording !== false || template.speakable) setSelected(template);
    setImporting(false);
  }} />;
  return <ProductionLibraryDialog title={title} onClose={onClose} submitLabel="应用音色" submitDisabled={!selected}
    onSubmit={() => { if (selected) { onChange(selected); onClose(); } }}>
    <VoiceDirectory ownerId={ownerId} allowRecording={allowRecording}
      picker={{ value: selected ? voiceKey(selected) : value, onChange: setSelected }} />
    <nav className="production-voices__toolbar" aria-label="音色选项">
      {ownerId !== "anonymous" && <Button type="button" variant="ghost" size="sm" onClick={() => setImporting(true)}><Upload size={16} />导入音色</Button>}
      {value && clearLabel && <Button type="button" variant="ghost" size="sm" onClick={clear}>{clearLabel}</Button>}
    </nav>
  </ProductionLibraryDialog>;
}
