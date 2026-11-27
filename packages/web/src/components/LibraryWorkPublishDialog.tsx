import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Gift } from "lucide-react";
import { fetchLibraryWorkPublication, publishLibraryWorkTemplate, type LibraryTextKind, type LibraryWorkPublication } from "../lib/api";
import { Button, ButtonLink } from "./ui/Button";
import "./DeconShareButton.css";

export function LibraryWorkPublishDialog({ kind, id, title, onClose }: {
  kind: LibraryTextKind; id: string; title: string; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [publication, setPublication] = useState<LibraryWorkPublication>();
  const [result, setResult] = useState<Awaited<ReturnType<typeof publishLibraryWorkTemplate>> | null>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    fetchLibraryWorkPublication(kind, id, controller.signal)
      .then(value => { if (!controller.signal.aborted) setPublication(value); }).catch(() => {});
    return () => controller.abort();
  }, [kind, id]);

  const reward = result?.reward ?? publication?.reward;
  const offering = !result && reward?.status === "eligible";
  const published = publication?.locked || Boolean(result && !result.pending);
  const templateId = result?.templateId ?? publication?.templateId;

  async function publish() {
    setPending(true);
    setError("");
    try {
      const receipt = await publishLibraryWorkTemplate(kind, id);
      setResult(receipt);
      if (!receipt.pending && kind === "long") {
        const state = await fetchLibraryWorkPublication(kind, id).catch(() => undefined);
        if (state) setPublication(state);
      }
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : "作品公开失败，请重试。"); }
    finally { setPending(false); }
  }

  return createPortal(<dialog ref={dialog} className="dsb-dialog" aria-labelledby="library-publish-title" onCancel={event => {
    event.preventDefault();
    if (!pending) onClose();
  }}>
    <h2 id="library-publish-title">{published ? `《${title}》已公开` : offering ? `公开《${title}》并领取奖励` : `公开《${title}》为模板`}</h2>
    {result ? <p role="status">{result.message}</p> : !published && <p className="dsb-hint">{offering
      ? "完结版本公开后，其他用户可阅读和下载。公开版本将永久保留，无法修改或撤回。"
      : "其他用户可阅读和下载此次发布的正文。完结版本公开后会锁定，无法修改或撤回。"}</p>}
    {(offering || reward?.status === "paid" || reward?.status === "pending") && <p className="dsb-reward" role="status"><Gift size={16} />
      {offering ? <>公开可获 <strong>¥{reward.amountYuan}</strong> 中转站余额</>
        : reward.status === "paid" ? <>¥{reward.amountYuan} 已充入中转站余额</> : <>¥{reward.amountYuan} 待到账，可重试</>}
    </p>}
    {error && <p className="dsb-error" role="alert">{error}</p>}
    <footer className="dsb-actions">
      <Button onClick={onClose} disabled={pending}>{result || published ? "关闭" : "取消"}</Button>
      {published && <ButtonLink href={templateId ? `/library/templates/${templateId}` : "/library/templates"}>查看公开模板</ButtonLink>}
      {(!result && !published || reward?.status === "pending") && <Button variant="primary" disabled={pending} onClick={() => void publish()}>
        {pending ? "正在处理…" : reward?.status === "pending" ? "重试到账" : "确认公开"}
      </Button>}
    </footer>
  </dialog>, document.body);
}
