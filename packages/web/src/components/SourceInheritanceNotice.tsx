import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { fetchBook, regenerateSourceInheritance } from "../lib/api";
import { Button } from "./ui/Button";

const MOUNT_LABELS = { styleGuide: "母本文风指南", examples: "母本表达例证", finale: "母本终局状态卡" } as const;
type MountKey = keyof typeof MOUNT_LABELS;

interface InheritanceReport {
  readonly styleGuide?: { readonly status?: string; readonly reason?: string };
  readonly examples?: { readonly status?: string; readonly reason?: string };
  readonly finale?: { readonly status?: string; readonly reason?: string };
}

/**
 * 二创继承失败提示条：建书时的挂载回执（book.sourceInheritance）里任何挂载件
 * absent 就亮出来，一键重新继承——静默失败到此为止。全部就绪或无回执时不渲染。
 */
export function SourceInheritanceNotice({ bookId }: { readonly bookId: string }) {
  const [failed, setFailed] = useState<ReadonlyArray<MountKey> | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchBook(bookId).then((detail) => {
      if (cancelled) return;
      const report = detail.book?.sourceInheritance as InheritanceReport | undefined;
      if (!report) { setFailed(null); return; }
      const absent = (Object.keys(MOUNT_LABELS) as MountKey[]).filter(key => report[key]?.status === "absent");
      setFailed(absent.length ? absent : null);
      setReason(absent.map(key => report[key]?.reason ?? "").find(Boolean) ?? "");
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [bookId]);

  if (!failed?.length) return null;
  const regenerate = () => {
    setBusy(true);
    setMessage(null);
    void regenerateSourceInheritance(bookId)
      .then(() => { setFailed(null); setMessage("已重新继承母本资料。"); })
      .catch((error: unknown) => setMessage(error instanceof Error ? error.message : "继承失败，请稍后再试"))
      .finally(() => setBusy(false));
  };
  return (
    <div className="wb-chat-error" role="alert">
      <AlertTriangle size={14} /> 母本资料未继承：{failed.map(key => MOUNT_LABELS[key]).join("、")}
      {reason ? `（${reason}）` : ""}
      <Button size="sm" variant="secondary" disabled={busy} onClick={regenerate}>{busy ? "正在继承…" : "重新继承"}</Button>
      {message && <span>{message}</span>}
    </div>
  );
}
