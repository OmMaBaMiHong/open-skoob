import { useEffect, useId, useRef, useState } from "react";
import { Coins, ScanSearch, Upload } from "lucide-react";
import { startPredefinedRewardTask } from "../lib/api";
import { apiUrl } from "../lib/api-origin";
import { Button } from "./ui/Button";
import "./DeconstructionPublicSwitch.css";

/* finesse · component: 拆书有奖活动卡 · register=product · tokens=inherited · 复用 wb2-modal 基底与 Button */
export function PredefinedBookRewardDialog({ book, onClose, onStarted }: {
  book: { assetId: string; title: string; amountYuan: number; author?: string; coverUrl?: string | null };
  onClose: () => void;
  onStarted: (slug: string) => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const starting = useRef(false);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    return () => { dialog.current?.close(); previous?.focus(); };
  }, []);
  async function start() {
    if (!file || starting.current) return;
    starting.current = true;
    setBusy(true); setError("");
    try { onStarted((await startPredefinedRewardTask(book.assetId, file)).deconstruction.slug); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "核对失败，请重新选择完整原著后重试。"); }
    finally { starting.current = false; setBusy(false); }
  }
  return <dialog ref={dialog} className="wb2-modal-box predefined-book-reward" aria-labelledby={titleId} aria-busy={busy}
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <div className="prb-hero">
      {book.coverUrl && <img className="prb-cover" src={apiUrl(book.coverUrl)} alt="" loading="lazy" decoding="async" />}
      <div className="prb-meta">
        <span className="prb-badge"><Coins size={11} strokeWidth={2.4} aria-hidden />拆书有奖</span>
        <h2 id={titleId}>《{book.title}》拆书任务</h2>
        <p className="prb-sub">{book.author && <>{book.author}<span className="prb-dot" /></>}百万字长篇</p>
      </div>
    </div>
    <div className="prb-body">
      <div className="prb-reward">
        <div className="prb-amount" aria-label={`奖励 ${book.amountYuan} 元`}><span>¥</span><b>{book.amountYuan}</b></div>
        <div className="prb-reward-desc">
          <b>余额奖励 · 全书仅一份</b>
          <span>第一个拆完并公开这本书的用户独得，直接充入中转站余额</span>
        </div>
      </div>
      <ol className="prb-steps">
        <li>
          <span className="prb-ico"><Upload size={17} aria-hidden /></span>
          <div><b>上传完整原著</b><p>选择这本书的 TXT / Markdown 原著（最大 64MB），系统核对通过后开始拆解。</p></div>
        </li>
        <li>
          <span className="prb-ico"><ScanSearch size={17} aria-hidden /></span>
          <div><b>AI 拆解全书</b><p>自动提炼目录、人物、设定与写法，生成可复用、可二创的拆书模板。</p></div>
        </li>
        <li>
          <span className="prb-ico"><Coins size={17} aria-hidden /></span>
          <div><b>公开领奖</b><p>首完并公开后，<em>¥{book.amountYuan}</em> 由平台核对后发至中转站余额。</p></div>
        </li>
      </ol>
      <label className={`prb-upload${file ? " is-filled" : ""}`}>
        <input type="file" accept=".txt,.md,.markdown" disabled={busy}
          onChange={event => { setFile(event.target.files?.[0] ?? null); setError(""); }} />
        <span className="prb-pick" aria-hidden>选择文件</span>
        <span className="prb-file" role="status">{busy ? "正在上传核对，请稍候…" : file ? file.name : `尚未选择文件 · 请选择《${book.title}》对应的完整原著`}</span>
      </label>
      <span role="alert" className="prb-error">{error}</span>
      <p className="prb-rules">公开后不能转回私密 · 拆解费用按你的 Key 正常计费</p>
      <div className="prb-actions">
        <Button variant="primary" disabled={!file || busy} onClick={() => void start()}>{busy ? "正在核对…" : "上传并开始拆书"}</Button>
        <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
      </div>
    </div>
  </dialog>;
}
