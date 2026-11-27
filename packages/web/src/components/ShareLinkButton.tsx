import { useState } from "react";
import { Loader2, Share2 } from "lucide-react";
import { Button } from "./ui/Button";

/** Share the existing page URL through the device, without creating a server-side grant. */
export function ShareLinkButton({ url, title, label = "分享" }: { url: string; title: string; label?: string }) {
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  async function share() {
    setBusy(true); setError(""); setCopied(false);
    try {
      const data = { title, url };
      if (navigator.share && (!navigator.canShare || navigator.canShare(data))) {
        try { await navigator.share(data); return; }
        catch (e) { if ((e as { name?: string } | null)?.name === "AbortError") return; }
      }
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch { setError("未能分享，请重试。"); }
    finally { setBusy(false); }
  }
  return <>
    <Button size="sm" disabled={busy} aria-busy={busy} onClick={share}>
      {busy ? <Loader2 size={14} className="spin"/> : <Share2 size={14}/>}
      {busy ? "分享中…" : copied ? "已复制" : label}
    </Button>
    {error && <span role="alert">{error}</span>}
  </>;
}
