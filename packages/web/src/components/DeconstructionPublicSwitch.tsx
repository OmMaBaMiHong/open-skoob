import { useEffect, useState } from "react";
import { fetchJson, type WorkPublicationReward } from "../lib/api";
import { Button } from "./ui/Button";
import "./DeconstructionPublicSwitch.css";

export interface PublicationState { public: boolean; canManage: boolean; canPublish: boolean; cloudUploadAvailable?: boolean; templateOnly?: boolean; bounty?: { amountYuan: number; status: string }; reward?: WorkPublicationReward }

/** 书单行内的单书公开开关：只管这一本书的拆书成果对不对站内其他人开放。 */
export function DeconstructionPublicSwitch({ slug, refreshKey, publication, onChange }: { slug: string; refreshKey?: string; publication?: PublicationState; onChange?: (value: PublicationState) => void }) {
  const [state, setState] = useState<PublicationState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (publication) { setState(publication); return; }
    let active = true;
    setState(null); setError("");
    fetchJson<PublicationState>(`/deconstructions/${encodeURIComponent(slug)}/publication`, { cache: "no-store" })
      .then(value => { if (active) { setState(value); } })
      .catch(() => { if (active) setError("公开状态读取失败"); });
    return () => { active = false; };
  }, [slug, attempt, refreshKey, publication]);
  async function publish() {
    if (!state || busy) return;
    if (state.public ? state.reward?.status !== "pending" : !window.confirm(`${state.reward?.status === "eligible" ? `完结公开可获 ¥${state.reward.amountYuan} 中转站余额，公开成果将锁定。` : ""}${state.bounty?.status === "eligible" ? `此书参与 ¥${state.bounty.amountYuan} 首完公开奖励，先到先得。` : ""}公开到模板库后，其他用户按平台定价使用，无法撤回为私密。原书全文、附件和私人对话仍仅自己可见。确认公开？`)) return;
    setBusy(true); setError("");
    try {
      const value = await fetchJson<PublicationState>(`/deconstructions/${encodeURIComponent(slug)}/publication`, {
        method: "PUT", body: JSON.stringify({ public: true }),
      });
      const next = { ...state, ...value };
      setState(next); onChange?.(next);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "暂时无法确认结果，请重试。"); }
    finally { setBusy(false); }
  }
  async function retryReward() {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const value = await fetchJson<{ bounty: PublicationState["bounty"] }>(`/deconstructions/${encodeURIComponent(slug)}/reward`, { method: "POST", body: "{}" });
      if (state) { const next = { ...state, bounty: value.bounty }; setState(next); onChange?.(next); }
    } catch (cause) { setError(cause instanceof Error ? cause.message : "入账未确认，请重试。"); }
    finally { setBusy(false); }
  }
  return <div className="deconstruction-public-switch" onClick={event => { event.stopPropagation(); }}>
    {state?.canManage ? <label>
      <span>本书公开</span>
      <button type="button" role="switch" aria-label="本书公开" aria-checked={state.public}
        disabled={busy || state.public || !state.canPublish} onClick={() => void publish()}><span /></button>
      <small>{busy ? "正在保存…" : state.public ? "已公开" : state.canPublish ? "仅自己可见" : "拆书完成后可公开"}</small>
    </label> : state ? <span>公开模板，按平台价格使用</span> : !error ? <span>正在读取公开状态…</span> : null}
    {error && <span role="alert">{error} {!state && <button onClick={() => setAttempt(n => n + 1)}>重试</button>}</span>}
    {state?.reward && <span role="status">{state.reward.status === "paid" ? `¥${state.reward.amountYuan} 完结公开奖励已到账` : state.reward.status === "pending" ? `¥${state.reward.amountYuan} 完结公开奖励待到账` : `完结公开可获 ¥${state.reward.amountYuan}`}
      {state.reward.status === "pending" && <Button size="sm" disabled={busy} onClick={() => void publish()}>重试到账</Button>}
    </span>}
    {state?.bounty && <span role="status">{state.bounty.status === "paid" ? `¥${state.bounty.amountYuan} 首完奖励已充入中转站余额` : state.bounty.status === "taken" ? "本书首完奖励已被领取" : state.bounty.status === "pending" ? `¥${state.bounty.amountYuan} 首完奖励待到账` : `首个全书拆完并公开的用户奖励 ¥${state.bounty.amountYuan}`}
      {state.public && ["pending", "eligible"].includes(state.bounty.status) && <Button size="sm" disabled={busy} onClick={() => void retryReward()}>{busy ? "确认到账中…" : state.bounty.status === "pending" ? "重试到账" : "领取奖励"}</Button>}
    </span>}
  </div>;
}

/** 详情页用：把这一本书的拆书成果贡献到云端模板库（仅上传成果，不上传原书全文或私人对话）。 */
export function DeconstructionContributionActions({ slug }: { slug: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  async function upload() {
    if (!window.confirm("上传并默认公开到模板库，其他用户按平台定价免费或付费使用，不能再设为私密。确认公开？")) return;
    setBusy(true); setError(""); setNotice("正在上传拆书成果，请稍候…");
    try {
      const result = await fetchJson<{ title: string; visibility: string }>(`/deconstructions/${encodeURIComponent(slug)}/cloud-upload`, { method: "POST", body: JSON.stringify({ public: true }) });
      setNotice(result.visibility === "public" ? `《${result.title}》已进入官方公共模板库。` : `《${result.title}》已上传，仅你的云端账号可见。`);
    } catch (cause) { setNotice(""); setError(cause instanceof Error ? cause.message : "上传失败，请重试"); }
    finally { setBusy(false); }
  }
  async function download() {
    setBusy(true); setError("");
    try {
      const bundle = await fetchJson(`/deconstructions/${encodeURIComponent(slug)}/template-bundle`, { cache: "no-store" });
      const url = URL.createObjectURL(new Blob([JSON.stringify(bundle)], { type: "application/json" }));
      const link = document.createElement("a"); link.href = url; link.download = "skoob-template.json"; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "导出失败"); }
    finally { setBusy(false); }
  }
  return <div className="deconstruction-contribution">
    <small>默认上传并公开，价格由平台设置。仅上传拆书成果，不上传原书全文或私人对话。</small>
    <div><Button size="sm" disabled={busy} onClick={() => void upload()}>上传并公开</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void download()}>导出模板包</Button></div>
    {notice && <span role="status">{notice}</span>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
