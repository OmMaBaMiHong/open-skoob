import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, Trash2 } from "lucide-react";
import { Button } from "./ui/Button";
import "./DeconstructionRecordList.css";
import "./LibraryBatchDelete.css";

type Item = { id: string; title: string };
type Result = Item & { state: "deleted" | "pending" | "failed"; message: string };

export function LibraryWorkSelection({ item, selected, disabled, onSelect }: {
  item: Item; selected: Set<string>; disabled?: boolean;
  onSelect: React.Dispatch<React.SetStateAction<Set<string>>>;
}) {
  return <label className="library-select"><input type="checkbox" aria-label={`选择${item.title}`}
    checked={selected.has(item.id)} disabled={disabled} onChange={event => {
      const checked = event.currentTarget.checked;
      onSelect(current => {
        const next = new Set(current);
        if (checked) next.add(item.id); else next.delete(item.id);
        return next;
      });
    }} /></label>;
}

/** Both library tabs use the existing per-record API, including its permission and activity checks. */
export function LibraryBatchDelete({ items, selected, onSelect, onExit, remove, permanent }: {
  items: Item[]; selected: Set<string>; onSelect: (ids: Set<string>) => void; onExit: () => void;
  remove: (id: string) => Promise<string | void>; permanent: boolean;
}) {
  const [targets, setTargets] = useState<Item[] | null>(null);
  const [results, setResults] = useState<Result[]>([]);
  const [busy, setBusy] = useState(false);
  const [processed, setProcessed] = useState(0);
  const [total, setTotal] = useState(0);
  const working = useRef(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const dialog = useRef<HTMLDialogElement | null>(null);
  const all = useRef<HTMLInputElement | null>(null);
  const chosen = items.filter(item => selected.has(item.id));
  useEffect(() => { if (all.current) all.current.indeterminate = chosen.length > 0 && chosen.length < items.length; }, [chosen.length, items.length]);
  const open = targets !== null;
  useEffect(() => {
    if (!open) return;
    dialog.current?.showModal(); dialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => {
      const button = trigger.current;
      if (button?.isConnected) (button.disabled ? button.parentElement?.querySelector<HTMLButtonElement>("button:last-child") : button)?.focus();
    };
  }, [open]);
  useEffect(() => { if (open && !busy) dialog.current?.querySelector<HTMLButtonElement>("button")?.focus(); }, [open, busy]);
  const failures = results.filter(result => result.state === "failed");
  function close() {
    if (working.current) return;
    setTargets(null);
    if (results.length) onSelect(new Set(failures.map(item => item.id)));
  }
  async function run() {
    if (working.current || !targets) return;
    working.current = true; setBusy(true); setProcessed(0);
    const attempt = results.length ? failures : targets;
    setTotal(attempt.length);
    const next = results.filter(result => result.state !== "failed");
    setResults(next);
    // ponytail: sequential cleanup avoids flooding graph/storage; parallelize only with measured safe capacity.
    for (const item of attempt) {
      try {
        const message = await remove(item.id);
        next.push({ ...item, state: message ? "pending" : "deleted", message: message ?? (permanent ? "已永久删除" : "已移入「已删除」，可恢复") });
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        next.push({ ...item, state: "failed", message: /作品正在生成|任务仍在执行|请先停止/.test(message) ? "任务仍在执行，请先暂停并等待退出，再重试。" : "删除未完成，记录保留，可重试。" });
      }
      setResults([...next]); setProcessed(count => count + 1);
    }
    working.current = false; setBusy(false);
  }
  return <>
    <div className="library-batch" aria-label="批量管理">
      <label className="library-select"><input ref={all} type="checkbox" aria-label="全选当前结果" disabled={!items.length} checked={!!items.length && chosen.length === items.length} onChange={event => onSelect(new Set(event.target.checked ? items.map(item => item.id) : []))} />全选当前结果</label>
      <span role="status">已选 {chosen.length} 项</span>
      <Button variant="danger" disabled={!chosen.length} onClick={event => { trigger.current = event.currentTarget; setResults([]); setTargets(chosen); }}><Trash2 size={16} />批量删除</Button>
      <Button variant="ghost" onClick={onExit}>退出批量管理</Button>
    </div>
    {targets && createPortal(<dialog ref={dialog} className="dcr-dialog library-batch-dialog" aria-labelledby="library-batch-title" aria-describedby="library-batch-copy" aria-busy={busy} onCancel={event => { event.preventDefault(); close(); }}>
      <h2 id="library-batch-title">{busy ? "正在批量删除…" : results.length ? "批量删除结果" : `${permanent ? "永久删除" : "删除"}这 ${targets.length} 项${permanent ? "作品" : "拆书记录"}？`}</h2>
      <p id="library-batch-copy">{permanent ? "将永久删除所选作品的正文、设定、目录、创作任务、专属图谱和数据库记录，不可恢复。母本、原文和共享模板保留；共创作品需全体写作者同意。" : "所选个人记录移入「已删除」，可随时恢复。母本原文、已保存进度、平台成果和报告公开状态均保留。"}</p>
      <ul className="library-batch-results">{targets.map(item => {
        const result = results.find(entry => entry.id === item.id);
        return <li key={item.id}><strong>{item.title}</strong>{result && <span className={`is-${result.state}`}>{result.message}</span>}</li>;
      })}</ul>
      <p role="status" aria-live="polite">{busy ? `正在处理：${processed} / ${total}` : results.length ? `已删除 ${results.filter(item => item.state === "deleted").length} 项 · 待确认 ${results.filter(item => item.state === "pending").length} 项 · 失败 ${failures.length} 项` : "确认后逐项处理，失败不会影响其余记录。"}</p>
      <div className="dcr-dialog-footer"><Button disabled={busy} onClick={close}>{results.length ? "完成" : "取消"}</Button>{(!results.length || failures.length > 0 || busy) && <Button variant="danger" disabled={busy} onClick={() => void run()}>{busy ? <><Loader2 className="spin" size={16} />正在处理…</> : failures.length ? "仅重试失败项" : permanent ? "永久删除" : "删除记录"}</Button>}</div>
    </dialog>, document.body)}
  </>;
}
