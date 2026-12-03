import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2 } from "lucide-react";
import { Button } from "./ui/Button";
import { bookExportUrl } from "../lib/api";
import { apiUrl } from "../lib/api-origin";
import { downloadLibraryFile } from "../lib/download";
import "./DeconShareButton.css";

export type LibraryDownloadKind = "long" | "short" | "deconstruction";

export function LibraryDownloadDialog({ kind, id, title, hasContent = true, onClose }: {
  kind: LibraryDownloadKind; id: string; title: string; hasContent?: boolean; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { dialog.current?.showModal(); }, []);

  const options = kind === "long" || kind === "short"
    ? ([["txt", "TXT"], ["md", "Markdown"], ["epub", "EPUB"]] as const).map(([format, label]) => ({
      key: format as string, label,
      url: kind === "short"
        ? apiUrl(`/api/v1/shorts/${encodeURIComponent(id)}/export?format=${format}`)
        : bookExportUrl(id, format),
      fileName: `${title}.${format}`,
    }))
    : [{
      key: "zip", label: "拆书成果 ZIP（Markdown）",
      url: apiUrl(`/api/v1/deconstructions/${encodeURIComponent(id)}/export`),
      fileName: `${title}.zip`,
    }];

  async function start(option: { key: string; url: string; fileName: string }) {
    if (busy) return;
    setBusy(option.key); setError("");
    try { await downloadLibraryFile(option.url, option.fileName); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "下载失败，请重试。"); }
    finally { setBusy(null); }
  }

  return createPortal(<dialog ref={dialog} className="dsb-dialog" aria-label={`下载《${title}》`}
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <h2>下载《{title}》</h2>
    <div className="dsb-download-options">
      {options.map(option => <Button key={option.key} disabled={!hasContent || busy !== null}
        title={hasContent ? undefined : "还没有正文可导出"} onClick={() => void start(option)}>
        {busy === option.key ? <><Loader2 className="spin" size={15} />正在准备下载…</> : option.label}
      </Button>)}
    </div>
    {error && <p role="alert" className="dsb-error">{error}</p>}
    <footer className="dsb-actions">
      <Button variant="ghost" disabled={busy !== null} onClick={onClose}>关闭</Button>
    </footer>
  </dialog>, document.body);
}
