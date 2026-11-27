import { useEffect, useRef, useState } from "react";
import { Share2 } from "lucide-react";
import { createPortal } from "react-dom";
import { Button } from "./ui/Button";
import type { DeconstructionTemplateMatch } from "../lib/deconstruction-template-match";
import type { DeconReuseOffer } from "../lib/api";
import "./DeconstructionTemplateMatchDialog.css";

export function DeconstructionTemplateMatchDialog({ templates, offers, detail = false, onView, onIndependent, onReuse, reuseBusyAsset, reuseError, onCancel }: {
  templates: ReadonlyArray<DeconstructionTemplateMatch>;
  /** 复用市场在售卡（拆解师体系）。传了就优先渲染，公开模板列表退居其后。 */
  offers?: ReadonlyArray<DeconReuseOffer>;
  detail?: boolean;
  onView?: (template: DeconstructionTemplateMatch) => void;
  onIndependent: () => void;
  onReuse?: (offer: DeconReuseOffer) => void;
  reuseBusyAsset?: string | null;
  reuseError?: string | null;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [linkCopied, setLinkCopied] = useState(false);
  const copyTemplateLink = (slug: string) => {
    const url = `${window.location.origin}/deconstruction/${encodeURIComponent(slug)}`;
    navigator.clipboard.writeText(url).then(() => {
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 2000);
    }).catch(() => undefined);
  };
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    ref.current?.querySelector<HTMLButtonElement>('[data-cancel]')?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  const hasOffers = !!offers?.length;
  return createPortal(<dialog ref={ref} className="dtm-dialog" aria-labelledby="dtm-title" onCancel={event => { event.preventDefault(); onCancel(); }}>
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
      <h2 id="dtm-title" style={{ margin: 0 }}>{detail ? "天王模板详情" : hasOffers ? "这本书已有拆解资产" : "找到同名拆书模板"}</h2>
      {templates.length > 0 && <button
        className="dtm-share-icon"
        aria-label="复制这本书的访问链接"
        title={linkCopied ? "已复制" : "复制链接，转发给朋友"}
        onClick={() => copyTemplateLink(templates[0].slug)}
      ><Share2 size={16} />{linkCopied ? "已复制" : ""}</button>}
    </div>
    <p>{detail
      ? "查看这份已有拆书成果。上传材料和输入仍保留在创作页。"
      : hasOffers
        ? "可按平台价格解锁这份拆书成果，图谱、专家团和二创共用一份授权，也可以独立拆书。"
        : "数据库里有同名作品，可以先查看是否适用，或按本次要求独立拆书。查看模板不会创建任务，上传材料和输入会保留。"}</p>
    {hasOffers && <ul className="dtm-offers">
      {offers!.map(offer => <li key={offer.assetId} className="dtm-offer">
        <div className="dtm-offer-main">
          <strong>{offer.title}</strong>
          <span className="dtm-offer-meta">拆解师：{offer.creatorName ?? "匿名"} · 已被复用 {offer.reuseCount} 次</span>
          {offer.summary && <span className="dtm-offer-summary">{offer.summary}</span>}
        </div>
        <div className="dtm-offer-action">
          {offer.granted
            ? <Button onClick={() => onReuse?.(offer)}>查看并使用</Button>
            : <Button variant="primary" disabled={!!reuseBusyAsset} onClick={() => onReuse?.(offer)}>
                {reuseBusyAsset === offer.assetId ? "复用中…" : offer.quote.price === 0 ? "确认免费解锁" : `支付 ¥${offer.quote.price.toFixed(2)} 解锁`}
              </Button>}
          <span className="dtm-offer-note">模型用量另按所选 API Key 计费</span>
        </div>
      </li>)}
    </ul>}
    {reuseError && <p className="dtm-reuse-error" role="alert">{reuseError}</p>}
    {!hasOffers && <ul>{templates.map(template => <li key={`${template.slug}:${template.revision}`}><div><strong>{template.title}</strong><span>已公开 · 完整拆书模板</span></div><Button onClick={() => onView?.(template)}>{detail ? "查看拆书资产" : "查看天王模板"}</Button></li>)}</ul>}
    <div className="dtm-actions"><Button data-cancel onClick={onCancel}>{detail ? "继续浏览" : "取消"}</Button>{!detail && <Button variant="primary" onClick={onIndependent}>{hasOffers ? "仍要独立拆书" : "仍要独立拆书"}</Button>}</div>
  </dialog>, document.body);
}
