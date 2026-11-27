/**
 * DeconShareDialog —— 拆书分享弹窗（受控组件）。
 *
 * 挂两处：详情页的「分享」按钮、拆书列表条目菜单的「分享」。
 * 弹窗内容 = 免登录链接（可复制）+ 模板池随机抽的海报（可保存 PNG）。
 * 数据缺槽位的模板自动出局；每个数字都来自真实资产记录。
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError, fetchJson, enableDeconShare, fetchPosterData, fetchWorkShareGraph } from "../lib/api";
import { pickRandomTemplate, posterLandingTemplate, renderPosterPng, templateName as posterTemplateName } from "../lib/share-poster";
import { pickShareLandingTemplate, shareLandingNames, shareLandingUrl } from "../lib/share-landing";
import { Button, ButtonLink } from "./ui/Button";
import "./DeconShareButton.css";

export function DeconShareDialog({ slug, title, open, onClose }: {
  slug: string;
  title: string;
  open: boolean;
  onClose: () => void;
}) {
  const [landingName, setLandingName] = useState("");
  const [link, setLink] = useState<string | null>(null);
  const [posterUrl, setPosterUrl] = useState<string | null>(null);
  const [templateName, setTemplateName] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [publishRequired, setPublishRequired] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [publishing, setPublishing] = useState(false);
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
    setLink(null); setPosterUrl(null); setError(null); setCopied(false); setPublishRequired(false);
    setLandingName(shareLandingNames[landing]);
    setTemplateName("");
    (async () => {
      try {
        const [share, data] = await Promise.all([
          enableDeconShare(slug),
          fetchPosterData(slug).catch(() => null),
        ]);
        if (cancelled) return;
        if (data) {
          const graph = await fetchWorkShareGraph("decon", share.token, AbortSignal.timeout(8000)).catch(() => null);
          if (cancelled) return;
          const picked = pickRandomTemplate(data, graph);
          const matchedLanding = posterLandingTemplate[picked];
          const shareUrl = shareLandingUrl(window.location.origin, share.path, matchedLanding);
          setLink(shareUrl);
          setLandingName(shareLandingNames[matchedLanding]);
          const blob = await renderPosterPng(data, picked, { shareUrl, graph });
          if (cancelled) return;
          if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
          const url = URL.createObjectURL(blob);
          objectUrl.current = url;
          setPosterUrl(url);
          setTemplateName(posterTemplateName(picked));
        } else {
          setLink(shareLandingUrl(window.location.origin, share.path, landing));
          setError("海报暂未生成，可以先复制分享链接。");
        }
      } catch (e) {
        if (!cancelled) {
          setPublishRequired(e instanceof ApiError && e.code === "PUBLICATION_REQUIRED");
          setError(e instanceof Error ? e.message : "分享开启失败，请重试。");
        }
      }
    })();
    return () => { cancelled = true; };
  }, [open, slug, attempt]);

  const publishAndShare = async () => {
    if (!window.confirm("公开到模板库后，其他用户按平台定价免费或付费使用，不能再设为私密。不会公开原书全文、附件或私人对话。确认公开并分享？")) return;
    setPublishing(true);
    try {
      await fetchJson(`/deconstructions/${encodeURIComponent(slug)}/publication`, { method: "PUT", body: JSON.stringify({ public: true }) });
      setAttempt(n => n + 1);
    } catch (e) { setError(e instanceof Error ? e.message : "公开失败，请重试。"); }
    finally { setPublishing(false); }
  };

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
    anchor.download = `焚诀-拆书分享-${title}.png`;
    anchor.click();
  };

  if (!open) return null;
  return createPortal(<dialog ref={dialogRef} className="dsb-dialog" aria-label="分享这本拆书" onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <h2>分享《{title}》</h2>
    <p className="dsb-hint">分享页展示公开模板。免费模板可直接查看；收费模板购买后可查看完整成果。海报采用真实资产数据。</p>
    <div className="dsb-linkrow">
      <input readOnly value={link ?? ""} aria-label="分享链接" onFocus={(event) => event.currentTarget.select()} />
      <Button variant="secondary" size="sm" disabled={!link} onClick={() => void copyLink()}>{copied ? "已复制" : "复制链接"}</Button>
    </div>
    {link && <p className="dsb-template">本次落地页：{landingName} · 链接打开后保持此版式 <ButtonLink href={link} target="_blank" rel="noopener noreferrer" variant="ghost" size="sm">预览分享页</ButtonLink></p>}
    {publishRequired && <Button disabled={publishing} onClick={() => void publishAndShare()}>{publishing ? "正在公开…" : "公开并生成分享"}</Button>}
    {error && <p className="dsb-error" role="alert">{error}</p>}
    {posterUrl
      ? <img src={posterUrl} className="dsb-poster" alt="分享海报预览" />
      : <div className="dsb-poster dsb-poster-empty">{error ? (link ? "本次仅提供链接。" : "暂未生成分享。") : "正在生成海报…"}</div>}
    {templateName && <p className="dsb-template">本张模板：{templateName} · 海报二维码与分享链接一致 · 再次打开随机选版</p>}
    <div className="dsb-actions">
      <Button variant="ghost" onClick={onClose}>关闭</Button>
      {posterUrl && <Button variant="primary" onClick={savePoster}>保存海报</Button>}
    </div>
  </dialog>, document.body);
}
