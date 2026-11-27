/**
 * 作品上传云端备份（客户端）。上传前讲清楚三件事：传什么、默认公开意味着什么、公开后不能撤回。
 * 只想备份就选私密，之后随时可以再公开（反过来不行，见后端 book-cloud-backup.ts）。
 */
import { useEffect, useRef, useState } from "react";
import { CloudUpload, Globe, Lock } from "lucide-react";
import { uploadBookBackup, type BookBackupResult } from "../lib/api";
import { Button } from "./ui/Button";
import "./CloudBackupDialog.css";

export function CloudBackupDialog({ bookId, title, open, onClose }: { bookId: string; title: string; open: boolean; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [visibility, setVisibility] = useState<"public" | "private">("public");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<BookBackupResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) { setResult(null); setError(null); setVisibility("public"); dialogRef.current?.showModal(); }
    else dialogRef.current?.close();
  }, [open]);

  const upload = async () => {
    setBusy(true); setError(null);
    try { setResult(await uploadBookBackup(bookId, visibility === "public")); }
    catch (e) { setError(e instanceof Error ? e.message : "上传没有完成，请稍后重试。"); }
    finally { setBusy(false); }
  };

  return <dialog ref={dialogRef} className="cbk" aria-labelledby="cbk-title" onClose={onClose} onCancel={e => { if (busy) e.preventDefault(); }}>
    <header className="cbk-head"><CloudUpload size={18} aria-hidden="true" /><h2 id="cbk-title">上传到云端备份</h2></header>
    {result ? <div className="cbk-body">
      <p className="cbk-done" role="status">《{title}》已上传到云端（{result.visibility === "public" ? "公开" : "私密"}）：{result.chapters} 章、{result.files} 个文件{result.graphId ? "、知识图谱" : ""}。</p>
      {result.renamed && <p className="cbk-note">原编号在云端已被占用（同名作品或之前删除过），这部作品在云端的编号是 {result.bookId}。</p>}
      <footer className="cbk-foot"><Button variant="primary" size="sm" onClick={onClose}>好的</Button></footer>
    </div> : <div className="cbk-body">
      <p>会上传《{title}》的书稿、章节、设定文件和这本书的知识图谱。本机内容保持不变，以后可以再次上传覆盖云端的那一份。</p>
      <fieldset className="cbk-choice" disabled={busy}>
        <legend className="cbk-legend">云端可见范围</legend>
        <label className={visibility === "public" ? "is-on" : ""}>
          <input type="radio" name="cbk-visibility" checked={visibility === "public"} onChange={() => setVisibility("public")} />
          <Globe size={16} aria-hidden="true" />
          <span><b>公开（默认）</b><small>在官网公开展示，其他人可以浏览并在此基础上二创。<strong>公开后不能改回私密。</strong></small></span>
        </label>
        <label className={visibility === "private" ? "is-on" : ""}>
          <input type="radio" name="cbk-visibility" checked={visibility === "private"} onChange={() => setVisibility("private")} />
          <Lock size={16} aria-hidden="true" />
          <span><b>私密</b><small>只有你自己能看到，用来备份和换设备恢复。之后可以随时改为公开。</small></span>
        </label>
      </fieldset>
      {error && <p className="cbk-error" role="alert">{error}</p>}
      <footer className="cbk-foot">
        <Button size="sm" onClick={onClose} disabled={busy}>取消</Button>
        <Button variant="primary" size="sm" onClick={() => void upload()} disabled={busy}>{busy ? "正在上传…" : visibility === "public" ? "公开上传" : "私密上传"}</Button>
      </footer>
    </div>}
  </dialog>;
}
