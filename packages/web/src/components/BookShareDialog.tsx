/**
 * BookShareDialog —— 作品分享弹窗（作品库 ⋯ 菜单）。
 * 与拆书分享弹窗同一交互语言：免登录链接（可复制）+ 海报预览（可保存 PNG）。
 * 根据已有内容随机选择特刊、图谱或首映海报，二维码与落地页成套匹配。
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { enableBookShare, fetchBookPosterData, fetchWorkShareGraph } from "../lib/api";
import { pickBookTemplate, posterLandingTemplate, renderBookPosterPng, templateName as posterTemplateName } from "../lib/share-poster";
import { pickShareLandingTemplate, shareLandingNames, shareLandingUrl } from "../lib/share-landing";
import { Button, ButtonLink } from "./ui/Button";
import "./DeconShareButton.css";

export function BookShareDialog({ bookId, title, open, onClose }: {
  bookId: string;
  title: string;
  open: boolean;
  onClose: () => void;
}) {
  const [landingName, setLandingName] = useState("");
  const [link, setLink] = useState<string | null>(null);
  const [posterUrl, setPosterUrl] = useState<string | null>(null);
  const [templateName, setTemplateName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const objectUrl = useRef<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open) dialogRef.current?.showModal();
    else dialogRef.current?.close();
  }, [open]);
  useEffect(() => () => {
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const landing = pickShareLandingTemplate();
    setLink(null); setPosterUrl(null); setError(null); setCopied(false);
    setLandingName(shareLandingNames[landing]);
    setTemplateName("");
    (async () => {
      try {
        const [share, data] = await Promise.all([
          enableBookShare(bookId),
          fetchBookPosterData(bookId).catch(() => null),
        ]);
        if (cancelled) return;
        if (!data) {
          setLink(shareLandingUrl(window.location.origin, share.path, landing));
          setError("海报暂未生成，可以先复制分享链接。"); return;
        }
        const graph = await fetchWorkShareGraph("book", share.token, AbortSignal.timeout(8000)).catch(() => null);
        if (cancelled) return;
        const picked = pickBookTemplate(graph);
        const matchedLanding = posterLandingTemplate[picked];
        const shareUrl = shareLandingUrl(window.location.origin, share.path, matchedLanding);
        setLink(shareUrl);
        setLandingName(shareLandingNames[matchedLanding]);
        const blob = await renderBookPosterPng(data, picked, { shareUrl, graph });
        if (cancelled) return;
        if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
        const url = URL.createObjectURL(blob);
        objectUrl.current = url;
        setPosterUrl(url);
        setTemplateName(posterTemplateName(picked));
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : "分享开启失败，请重试。");
      }
    })();
    return () => { cancelled = true; };
  }, [open, bookId]);

  const copyLink = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("复制失败，请手动选中链接复制。");
    }
  };

  const savePoster = () => {
    if (!posterUrl) return;
    const anchor = document.createElement("a");
    anchor.href = posterUrl;
    anchor.download = `焚诀-作品分享-${title}.png`;
    anchor.click();
  };

  if (!open) return null;
  return createPortal(<dialog ref={dialogRef} className="dsb-dialog" aria-label="分享这部作品" onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <h2>分享《{title}》</h2>
    <p className="dsb-hint">拿到链接的人不用登录就能看这部作品的进度与设定档案；海报本地即时生成，数据全部来自作品记录。</p>
    <div className="dsb-linkrow">
      <input readOnly value={link ?? ""} aria-label="分享链接" onFocus={(event) => event.currentTarget.select()} />
      <Button variant="secondary" size="sm" disabled={!link} onClick={() => void copyLink()}>{copied ? "已复制" : "复制链接"}</Button>
    </div>
    {link && <p className="dsb-template">本次落地页：{landingName} · 链接打开后保持此版式 <ButtonLink href={link} target="_blank" rel="noopener noreferrer" variant="ghost" size="sm">预览分享页</ButtonLink></p>}
    {error && <p className="dsb-error" role="alert">{error}</p>}
    {posterUrl
      ? <img src={posterUrl} className="dsb-poster" alt="作品分享海报预览" />
      : <div className="dsb-poster dsb-poster-empty">{error ? "本次仅提供链接。" : "正在生成海报…"}</div>}
    {templateName && <p className="dsb-template">本张模板：{templateName} · 海报二维码与分享链接一致 · 再次打开随机选版</p>}
    <div className="dsb-actions">
      <Button variant="ghost" onClick={onClose}>关闭</Button>
      {posterUrl && <Button variant="primary" onClick={savePoster}>保存海报</Button>}
    </div>
  </dialog>, document.body);
}
