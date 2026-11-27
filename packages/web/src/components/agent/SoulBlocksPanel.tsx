import { Fragment, useEffect, useRef, useState } from "react";
import { FileText, Fingerprint } from "lucide-react";
import type { SoulBlock, SoulBlockHistory, SoulBlocksView } from "../../../../engine-contracts/src/soul-blocks";
import type { SoulSubjectRef } from "../../../../engine-contracts/src/soul";
import { fetchSoulBlocks, fetchSoulNoteHistory, restoreSoulWorkingNotes, saveSoulWorkingNotes } from "../../lib/soul-api";
import { Button } from "../ui/Button";

const identityLabels: Record<string, string> = {
  name: "名字", persona: "性格与人设", bio: "简介", goal: "目标", appearance: "外貌",
  behavior: "行为与风格", abilities: "能力", relationships: "关系设定",
};

function OriginalIdentity({ block }: { block: SoulBlock }) {
  let fields: Array<[string, string]> = [];
  let fallback = block.content?.trim() || "暂无法读取原档案";
  try {
    const parsed = JSON.parse(block.content ?? "null");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      fields = Object.entries(parsed).flatMap(([key, value]) => typeof value === "string" && value.trim() ? [[identityLabels[key] ?? key, value]] : []);
      fallback = "暂无原始身份资料";
    }
  } catch { /* Original identity may be stored as plain text. */ }
  return <details className="bot-surface bot-fold">
    <summary><Fingerprint size={17} aria-hidden="true" />原始身份</summary>
    {fields.length > 0 ? <dl className="bot-identity-fields">{fields.map(([label, value]) => <Fragment key={label}><dt>{label}</dt><dd>{value}</dd></Fragment>)}</dl>
      : <p className="bot-fold-body">{fallback}</p>}
  </details>;
}

export function SoulBlocksPanel({ subject }: { subject: SoulSubjectRef }) {
  const [view, setView] = useState<SoulBlocksView | null>(null);
  const [draft, setDraft] = useState("");
  const [history, setHistory] = useState<SoulBlockHistory | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const operation = useRef<AbortController | null>(null);
  const { namespace, uid } = subject;
  const note = view?.blocks.find(block => block.id === "working-notes");
  const identity = view?.blocks.find(block => block.id === "identity");

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void fetchSoulBlocks({ namespace, uid }, controller.signal)
      .then(value => {
        if (controller.signal.aborted) return;
        setView(value);
        setDraft(value.blocks.find(block => block.id === "working-notes")?.content ?? "");
      })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "无法读取灵魂工作块"); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); operation.current?.abort(); operation.current = null; };
  }, [namespace, uid]);

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setNotice("");
    setError("");
    try {
      await action(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "工作备注操作失败");
    } finally {
      if (operation.current === controller) operation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function accept(saved: SoulBlock, message: string, keepDraft = false) {
    setView(previous => previous && { ...previous, blocks: previous.blocks.map(block => block.id === saved.id ? saved : block) });
    if (!keepDraft) setDraft(saved.content ?? "");
    setHistory(null);
    setNotice(message);
  }

  const refresh = () => void run(async signal => {
    const next = await fetchSoulBlocks(subject, signal);
    if (signal.aborted) return;
    if (!view) setDraft(next.blocks.find(block => block.id === "working-notes")?.content ?? "");
    else setNotice("已回读最新修订，当前草稿仍可编辑。");
    setView(next);
    setHistory(null);
  });

  const dirty = Boolean(note && draft !== (note.content ?? ""));
  return <section className="bot-soul-docs" aria-label="灵魂档案">
    {identity && <OriginalIdentity block={identity} />}
    {loading && <p className="bot-empty" role="status">正在读取灵魂档案…</p>}
    {note && <details className="bot-surface bot-fold">
      <summary><FileText size={17} aria-hidden="true" />工作笔记</summary>
      <fieldset className="bot-fold-body bot-notes" disabled={busy}>
        {note.status === "source_unavailable" && <p role="status">当前保存版本的原文暂时不可读。</p>}
        <label className="tadm-field">私人工作备注
          <textarea rows={4} value={draft} onChange={event => setDraft(event.target.value)} />
        </label>
        <footer className="bot-actions">
          <Button size="sm" variant="primary" disabled={!dirty} onClick={() => void run(async signal => {
            const saved = await saveSoulWorkingNotes(subject, { content: draft, expectedRevision: note.revisionId }, signal);
            if (!signal.aborted) accept(saved, "已保存");
          })}>保存备注</Button>
          <Button size="sm" aria-expanded={Boolean(history)} onClick={() => {
            if (history) return setHistory(null);
            void run(async signal => {
              const result = await fetchSoulNoteHistory(subject, signal);
              if (!signal.aborted) setHistory(result);
            });
          }}>修订历史</Button>
        </footer>
        {history && <section aria-label="私人工作备注修订历史">
          {history.revisions.length === 0 && <p className="tadm-field-hint">还没有备注修订。</p>}
          {history.revisions.length > 0 && <ol className="bot-note-history">{history.revisions.map(revision => <li key={revision.revisionId}>
            <details>
              <summary>{new Date(revision.createdAt).toLocaleString()}{revision.revisionId === note?.revisionId ? " · 当前版本" : ""}</summary>
              <p>{revision.sourceStatus === "available" ? revision.content || "空备注" : "原文暂不可读"}</p>
              {revision.sourceStatus === "available" && revision.revisionId !== note.revisionId && <Button size="sm"
                onClick={() => void run(async signal => {
                  const saved = await restoreSoulWorkingNotes(subject, { revisionId: revision.revisionId, expectedRevision: note.revisionId }, signal);
                  if (!signal.aborted) accept(saved, dirty ? "已恢复为新修订，当前草稿保留。" : "已恢复为新修订。", dirty);
                })}>恢复此版本</Button>}
            </details>
          </li>)}</ol>}
        </section>}
        {error && <p className="tadm-error" role="alert">{error}</p>}
        {error && <Button size="sm" onClick={refresh}>回读最新，保留草稿</Button>}
        {notice && <p className="tadm-notice" role="status">{notice}</p>}
      </fieldset>
    </details>}
    {!note && error && <section className="bot-surface bot-fold">
      <p className="tadm-error" role="alert">{error}</p>
      <Button size="sm" disabled={busy} onClick={refresh}>重新读取</Button>
    </section>}
  </section>;
}
