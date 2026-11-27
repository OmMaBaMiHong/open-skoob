/**
 * BookUnlockCard —— 公开模板的付费解锁卡。
 *
 * 图谱下钻撞上 403 UNLOCK_REQUIRED / BOOK_CREATION_EARLY 时渲染：
 * 公开收费书展示平台定价，付费走中转站余额，
 * 解锁成功回调父级重拉图谱（解锁一次，图谱+聊天挂母本+写书挂载全通）。
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, Lock } from "lucide-react";
import { postBookUnlock, unlockInfoFromError, type BookUnlockInfo } from "../lib/api";
import { readAuth } from "../lib/auth-storage";
import { startOAuthLogin } from "../lib/account";
import { Button } from "./ui/Button";
import "./DeconstructionTemplateMatchDialog.css";

function wanWords(words: number | null): string {
  if (words == null || !Number.isFinite(words) || words <= 0) return "字数待统计";
  const wan = words / 10_000;
  return wan >= 1 ? `${Math.round(wan).toLocaleString()}万字` : `${words.toLocaleString()}字`;
}

export function BookUnlockCard({ info: initialInfo, onUnlocked, onBusyChange }: { info: BookUnlockInfo; onUnlocked: () => void; onBusyChange?: (busy: boolean) => void }) {
  const [info, setInfo] = useState(initialInfo);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const unlock = async () => {
    if (!readAuth()) { startOAuthLogin(); return; }
    setLoading(true);
    onBusyChange?.(true);
    setError(null);
    try {
      await postBookUnlock(info.graphId, info.priceYuan ?? 0, info.assetId);
      onUnlocked();
    } catch (e) {
      const updated = unlockInfoFromError(e);
      if (updated) setInfo(updated);
      setError(e instanceof Error ? e.message : "解锁失败，请稍后重试。");
    } finally {
      setLoading(false);
      onBusyChange?.(false);
    }
  };

  return (
    <div className="kg-unlock-card" role="alert">
      <div className="kg-unlock-head">
        <Lock size={16} />
        <strong>{info.title}</strong>
        {info.author && info.author !== "上传材料作者" && <span className="kg-unlock-author">{info.author}</span>}
      </div>
      {info.words != null && <div className="kg-unlock-meta">
        <span>{wanWords(info.words)}</span>
        {info.entities != null && <span>· 图谱 {info.entities} 个实体</span>}
      </div>}
      {info.eligible ? (
        <>
          <p className="kg-unlock-hint">这是付费公开模板。购买后可查看完整知识图谱，并可在智能体聊天与写书中挂载使用，一次解锁长期有效。</p>
          <Button onClick={unlock} disabled={loading}>
            {loading && <Loader2 size={14} className="spin" />}
            {loading ? "解锁中…" : info.priceYuan === 0 ? "免费使用" : info.priceYuan != null ? `支付 ${info.priceYuan.toFixed(2)} 元解锁` : "解锁"}
          </Button>
          {error && <div className="kg-unlock-error">{error}</div>}
        </>
      ) : (
        <p className="kg-unlock-hint">拆书尚未完成，暂不可解锁。</p>
      )}
    </div>
  );
}

export function BookUnlockDialog({ info, onUnlocked, onClose }: { info: BookUnlockInfo; onUnlocked: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    ref.current?.querySelector<HTMLButtonElement>("[data-cancel]")?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  return createPortal(<dialog ref={ref} className="dtm-dialog" aria-label="购买公开模板" onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <BookUnlockCard info={info} onUnlocked={onUnlocked} onBusyChange={setBusy} />
    <div className="dtm-actions"><Button data-cancel disabled={busy} onClick={onClose}>继续浏览</Button></div>
  </dialog>, document.body);
}
