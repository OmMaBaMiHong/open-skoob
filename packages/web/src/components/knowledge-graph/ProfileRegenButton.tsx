/**
 * 实体档案「AI 补全」按钮 —— 档案薄节点的兜底入口。
 *
 * 原拆书管线不变：材料稀薄的实体刻意留空。这个按钮让用户显式发起单点补全：
 * 装配图谱已有材料调模型生成完整档案，写回后永久保存、不再调模型。
 * 生成是模型调用（约半分钟），按钮带转圈态；结果无论成败都就地说明。
 */
import { useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import { regenEntityProfile } from "../../lib/api";
import { Button } from "../ui/Button";
import "../EntityDossierModal.css";

export function ProfileRegenButton({ graphId, name, onRegenerated }: {
  readonly graphId: string;
  readonly name: string;
  /** 生成成功后回调（父层据此重新拉档案）。 */
  readonly onRegenerated?: () => void;
}) {
  const [state, setState] = useState<"idle" | "loading" | "done" | "skipped" | "error">("idle");
  const [note, setNote] = useState("");

  const run = async () => {
    if (state === "loading") return;
    setState("loading");
    setNote("");
    try {
      const result = await regenEntityProfile(graphId, name);
      if (result.regenerated) {
        setState("done");
        onRegenerated?.();
      } else {
        setState("skipped");
        setNote(result.message ?? "现有档案已是完整，无需补全。");
      }
    } catch (error) {
      setState("error");
      setNote((error as Error).message || "补全失败，请稍后重试。");
    }
  };

  return <span className="profile-regen">
    <Button variant="secondary" size="sm" pill className="profile-regen-control" onClick={run} disabled={state === "loading"}>
      {state === "loading" ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
      {state === "loading" ? "AI 补全中，约需半分钟…" : state === "done" ? "已补全" : "AI 补全档案"}
    </Button>
    {(state === "skipped" || state === "error") && (
      <span className={`profile-regen-note${state === "error" ? " err" : ""}`}>{note}</span>
    )}
  </span>;
}
