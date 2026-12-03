/**
 * WritersRoomPanel —— 编剧室（多人共创）：谁在执笔、闸门评审到哪了、大家提了什么。
 *
 * 只对多于一个写作者的书显示（个人创作的书不出现）。规则：当值主笔提交闸门 →
 * 异议窗口内没人反对就进正史；有人反对（必须写理由）转表决；到期不卡死。
 * 见 docs/plans/2026-10-01-personal-agent-and-co-creation.md 第 3 步。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  fetchWorkbenchRoom, handOverRoomPen, postRoomProposal, saveRoomSettings, voteRoomReview,
  type RoomReview, type RoomState,
} from "../lib/api";
import { Button } from "./ui/Button";
import "./WritersRoomPanel.css";

function left(iso: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso) - Date.now();
  if (ms <= 0) return "已到期，马上定案";
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `还剩 ${h} 小时 ${m} 分` : `还剩 ${m} 分钟`;
}

const STATUS_LABEL: Readonly<Record<RoomReview["status"], string>> = {
  objection: "异议窗口", voting: "表决中", passed: "已进正史", rejected: "已打回",
};

export function WritersRoomPanel({ bookId, refreshKey, onPendingChange }: { bookId: string; refreshKey?: unknown; onPendingChange?: (bookId: string, reviews: ReadonlyArray<RoomReview>) => void }) {
  const [room, setRoom] = useState<RoomState | null>(null);
  const [proposal, setProposal] = useState("");
  const [objecting, setObjecting] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<RoomState["settings"] | null>(null);

  const reload = useCallback(async () => {
    try { setRoom(await fetchWorkbenchRoom(bookId)); }
    catch { /* 编剧室读不到不影响写作页 */ }
  }, [bookId]);

  useEffect(() => {
    void reload();
    // 评审有倒计时、别人会投票：轻量轮询，不另开一条 SSE。
    const timer = setInterval(() => { if (!document.hidden) void reload(); }, 20_000);
    return () => clearInterval(timer);
  }, [reload, refreshKey]);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await fn(); await reload(); }
    catch (e) { setError(e instanceof Error ? e.message : "操作失败"); }
    finally { setBusy(false); }
  };

  const pending = useMemo(() => room?.enabled && (room.myRole === "owner" || room.myRole === "co_creator")
    ? room.reviews.filter(r => (r.status === "objection" || r.status === "voting") && r.penHolder?.userId !== room.me && !r.votes.some(v => v.userId === room.me)) : [], [room]);
  useEffect(() => { onPendingChange?.(bookId, pending); }, [bookId, pending, onPendingChange]);

  if (!room?.enabled) return null;
  const canWrite = room.myRole === "owner" || room.myRole === "co_creator";
  const iHoldPen = !!room.current?.penHolder && room.current.penHolder.userId === room.me;
  const active = room.reviews.filter((r) => r.status === "objection" || r.status === "voting");
  const recent = room.reviews.filter((r) => r.status === "passed" || r.status === "rejected").slice(0, 3);

  return (
    <section className="wr-panel" aria-label="编剧室">
      <header className="wr-head">
        <strong>编剧室</strong>
        <span className="wr-rule">
          按{room.settings.rotationUnit === "volume" ? "卷" : "章"}轮值 · 异议 {room.settings.objectionHours} 小时 · 表决 {room.settings.voteHours} 小时
        </span>
        {room.myRole === "owner" && !editing && (
          <Button size="sm" variant="ghost" onClick={() => setEditing(room.settings)}>改规则</Button>
        )}
      </header>

      {editing && (
        <div className="wr-settings">
          <label>轮值
            <select value={editing.rotationUnit} onChange={(e) => setEditing({ ...editing, rotationUnit: e.target.value === "volume" ? "volume" : "chapter" })}>
              <option value="chapter">按章</option>
              <option value="volume">按卷</option>
            </select>
          </label>
          <label>异议窗口（小时）
            <input type="number" min={1} max={168} value={editing.objectionHours} onChange={(e) => setEditing({ ...editing, objectionHours: Number(e.target.value) })} />
          </label>
          <label>表决窗口（小时）
            <input type="number" min={1} max={168} value={editing.voteHours} onChange={(e) => setEditing({ ...editing, voteHours: Number(e.target.value) })} />
          </label>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void act(async () => { await saveRoomSettings(bookId, editing); setEditing(null); })}>保存</Button>
          <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>取消</Button>
        </div>
      )}

      {room.current && (
        <div className="wr-pen">
          「{room.current.label}」由 <b>{iHoldPen ? "你" : room.current.penHolder?.name ?? "—"}</b> 执笔
          {iHoldPen ? "：生成、改稿、提交闸门都由你来。" : "：你可以提案；主笔提交后可以投票。"}
          {canWrite && iHoldPen && room.writers.length > 1 && (
            <select
              className="wr-handover"
              aria-label="换班"
              value=""
              disabled={busy}
              onChange={(e) => { const to = e.target.value; if (to) void act(() => handOverRoomPen(bookId, to)); }}
            >
              <option value="">换给…</option>
              {room.writers.filter((w) => w.userId !== room.me).map((w) => <option key={w.userId} value={w.userId}>{w.name}</option>)}
            </select>
          )}
        </div>
      )}

      {active.map((r) => {
        const mine = r.votes.find((v) => v.userId === room.me);
        const isPen = r.penHolder?.userId === room.me;
        return (
          <div key={r.id} className={`wr-review is-${r.status}`}>
            <div className="wr-review-head">
              <span>「{r.label}」{STATUS_LABEL[r.status]}</span>
              <span className="wr-countdown">{left(r.status === "voting" ? r.voteDeadline : r.objectionDeadline)}</span>
            </div>
            <div className="wr-review-sub">
              {r.penHolder?.name} 提交{r.status === "objection" ? "，没人反对就自动进正史" : "，多数决；平票按主笔，到期不卡死"}
            </div>
            {r.votes.length > 0 && (
              <ul className="wr-votes">
                {r.votes.map((v) => <li key={v.userId}>{v.name}：{v.choice === "approve" ? "赞成" : `反对 —— ${v.reason ?? ""}`}</li>)}
              </ul>
            )}
            {canWrite && !isPen && (
              objecting === r.id
                ? (
                  <div className="wr-object">
                    <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="反对理由（主笔会按它重写）" aria-label="反对理由" />
                    <Button size="sm" variant="secondary" disabled={busy || !reason.trim()}
                      onClick={() => void act(async () => { await voteRoomReview(bookId, r.id, "reject", reason.trim()); setObjecting(null); setReason(""); })}>提交反对</Button>
                    <Button size="sm" variant="ghost" onClick={() => setObjecting(null)}>取消</Button>
                  </div>
                )
                : (
                  <div className="wr-actions">
                    <Button size="sm" variant="secondary" disabled={busy || mine?.choice === "approve"} onClick={() => void act(() => voteRoomReview(bookId, r.id, "approve"))}>赞成</Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => setObjecting(r.id)}>{mine?.choice === "reject" ? "改反对理由" : "反对"}</Button>
                  </div>
                )
            )}
          </div>
        );
      })}

      {recent.map((r) => (
        <div key={r.id} className={`wr-done is-${r.status}`}>「{r.label}」{STATUS_LABEL[r.status]}：{r.decisionReason}</div>
      ))}

      {room.proposals.length > 0 && (
        <ul className="wr-proposals" aria-label="提案">
          {room.proposals.map((p) => <li key={p.id}><b>{p.author}</b>：{p.content}</li>)}
        </ul>
      )}
      {canWrite && (
        <div className="wr-propose">
          <input value={proposal} onChange={(e) => setProposal(e.target.value)} placeholder="提个想法给当值主笔（会进生成的上下文）" aria-label="提案" />
          <Button size="sm" variant="secondary" disabled={busy || !proposal.trim()}
            onClick={() => void act(async () => { await postRoomProposal(bookId, proposal.trim()); setProposal(""); })}>提案</Button>
        </div>
      )}
      {error && <p className="wr-error" role="alert">{error}</p>}
    </section>
  );
}
