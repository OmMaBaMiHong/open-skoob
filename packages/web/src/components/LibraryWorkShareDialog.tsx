import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { enableLibraryWorkShare, type LibraryShareKind } from "../lib/api";
import { Button, ButtonLink } from "./ui/Button";
import "./DeconShareButton.css";

export function LibraryWorkShareDialog({ kind, id, title, onClose }: {
  kind: LibraryShareKind;
  id: string;
  title: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { dialog.current?.showModal(); }, []);

  async function createLink() {
    setBusy(true);
    setError("");
    try {
      const result = await enableLibraryWorkShare(kind, id);
      setLink(new URL(result.path, window.location.origin).href);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "分享链接生成失败，请重试。");
    } finally { setBusy(false); }
  }

  async function copyLink() {
    try { await navigator.clipboard.writeText(link); setCopied(true); }
    catch { setError("复制失败，请选中链接手动复制。"); }
  }

  return createPortal(<dialog ref={dialog} className="dsb-dialog" aria-label="分享这部作品"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <h2>分享《{title}》</h2>
    <p className="dsb-hint">持链接的人可以免登录查看{kind === "short" ? "作品简介" : "作品概览"}。</p>
    {link && <label className="dsb-linkrow"><input value={link} readOnly aria-label="分享链接" onFocus={event => event.currentTarget.select()} /></label>}
    {error && <p role="alert" className="dsb-error">{error}</p>}
    <footer className="dsb-actions">
      <Button variant="ghost" onClick={onClose}>关闭</Button>
      {link ? <><ButtonLink href={link} target="_blank" rel="noopener noreferrer">预览分享页</ButtonLink>
        <Button variant="primary" onClick={() => void copyLink()}>{copied ? "已复制" : "复制链接"}</Button></>
        : <Button variant="primary" disabled={busy} onClick={() => void createLink()}>{busy ? "正在生成…" : "生成分享链接"}</Button>}
    </footer>
  </dialog>, document.body);
}
