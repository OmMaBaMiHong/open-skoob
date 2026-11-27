/**
 * CoCreateDialog —— 共创（编剧室模式）：成员名单 + 邀请链接 + 退出。
 *
 * 发起人与共创者共同拥有这本书，都能发邀请；围观者只读。
 * 规则讲在弹窗里：正史只在闸门处前进、分歧走支线——见
 * docs/plans/2026-10-01-personal-agent-and-co-creation.md 第 3 步。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bot } from "lucide-react";
import {
  BOOK_ROLE_LABEL, createBookInvite, fetchBookMembers, fetchConsensus, fetchContributions, leaveBook, removeBookMember, voteConsensus,
  type BookMemberView, type BookRole, type ConsensusCard, type ContributionShareView,
} from "../lib/api";
import { Button } from "./ui/Button";
import "./DeconShareButton.css";

export function CoCreateDialog({ bookId, title, open, onClose, onLeft }: {
  bookId: string;
  title: string;
  open: boolean;
  onClose: () => void;
  /** 自己退出之后（书从我的书库里消失）。 */
  onLeft?: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [members, setMembers] = useState<ReadonlyArray<BookMemberView>>([]);
  const [myRole, setMyRole] = useState<BookRole | null>(null);
  const [inviteRole, setInviteRole] = useState<"co_creator" | "viewer">("co_creator");
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [shares, setShares] = useState<ReadonlyArray<ContributionShareView>>([]);
  const [cards, setCards] = useState<ReadonlyArray<ConsensusCard>>([]);

  useEffect(() => {
    if (open) dialogRef.current?.showModal();
    else dialogRef.current?.close();
  }, [open]);

  const reload = useCallback(async () => {
    try {
      const d = await fetchBookMembers(bookId);
      setMembers(d.members);
      setMyRole(d.myRole);
      if (d.members.filter((m) => m.role !== "viewer").length > 1) {
        const [s, c] = await Promise.all([fetchContributions(bookId).catch(() => []), fetchConsensus(bookId).catch(() => [])]);
        setShares(s);
        setCards(c.filter((card) => card.status === "pending"));
      } else {
        setShares([]);
        setCards([]);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "成员名单读取失败");
    }
  }, [bookId]);

  useEffect(() => {
    if (!open) return;
    setLink(null); setError(null); setCopied(false);
    void reload();
  }, [open, reload]);

  const canInvite = myRole === "owner" || myRole === "co_creator";

  const invite = async () => {
    setBusy(true); setError(null); setCopied(false);
    try {
      const created = await createBookInvite(bookId, inviteRole);
      setLink(`${window.location.origin}${created.path}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "邀请生成失败");
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!link) return;
    try { await navigator.clipboard.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { setError("复制失败，请手动选中链接复制。"); }
  };

  const remove = async (m: BookMemberView) => {
    if (!window.confirm(`提议把 ${m.name} 移出这本书？共创的书要其他写作者全部同意；已经写进正史的内容会保留。`)) return;
    try {
      const r = await removeBookMember(bookId, m.userId);
      if (r.pending) setError(null);
      await reload();
    } catch (e) { setError(e instanceof Error ? e.message : "移除失败"); }
  };

  const vote = async (card: ConsensusCard, choice: "approve" | "reject") => {
    try { await voteConsensus(bookId, card.id, choice); await reload(); }
    catch (e) { setError(e instanceof Error ? e.message : "表态失败"); }
  };

  const leave = async () => {
    const heirNote = myRole === "owner" ? "发起人身份会转给最早加入的共创者。" : "";
    if (!window.confirm(`退出《${title}》？你写进正史的内容会留在书里，其他成员继续使用。${heirNote}`)) return;
    try { await leaveBook(bookId); onLeft?.(); onClose(); }
    catch (e) { setError(e instanceof Error ? e.message : "退出失败"); }
  };

  if (!open) return null;
  return createPortal(<dialog ref={dialogRef} className="dsb-dialog" aria-label="共创" onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <h2>共创《{title}》</h2>
    <p className="dsb-hint">
      发起人和共创者<b>共同拥有</b>这本书和它的角色、设定、书 Skill。大家在「编剧室」群里讨论，各自的个人智能体也在场。
      正史只有一条：轮值主笔定稿，提交后有异议窗口，没人反对就进正史，有异议再表决；不同意的方向写成支线，不会互相覆盖。
    </p>

    <ul className="cocreate-members" aria-label="成员">
      {members.map((m) => (
        <li key={m.userId}>
          <span className="cocreate-name">{m.name}{m.isMe ? "（我）" : ""}</span>
          <span className="cocreate-role">{BOOK_ROLE_LABEL[m.role]}</span>
          {m.avatarName && <span className="cocreate-avatar" title="个人智能体"><Bot size={12} /> {m.avatarName}</span>}
          {canInvite && m.role !== "owner" && !m.isMe && (
            <Button variant="ghost" size="sm" onClick={() => void remove(m)}>提议移出</Button>
          )}
        </li>
      ))}
    </ul>

    {cards.length > 0 && (
      <div className="cocreate-cards" aria-label="待全员确认">
        {cards.map((card) => {
          const mine = members.find((m) => m.isMe);
          const me = card.voters.find((v) => v.userId === mine?.userId);
          return (
            <div key={card.id} className="cocreate-card">
              <div><b>{card.requester}</b> 提议「{card.label}」· 需全员同意 · {new Date(card.expiresAt).toLocaleDateString()} 前有效</div>
              <div className="cocreate-voters">{card.voters.map((v) => `${v.name}${v.choice === "approve" ? "（赞成）" : v.choice === "reject" ? "（反对）" : "（未投票）"}`).join("　")}</div>
              {me && me.choice === null && (
                <div className="dsb-actions">
                  <Button size="sm" variant="secondary" onClick={() => void vote(card, "approve")}>同意</Button>
                  <Button size="sm" variant="ghost" onClick={() => void vote(card, "reject")}>反对</Button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    )}

    {shares.length > 0 && (
      <table className="cocreate-shares" aria-label="贡献与份额">
        <thead><tr><th>成员</th><th>正史章节</th><th>采纳提案</th><th>份额</th><th>累计记账</th></tr></thead>
        <tbody>
          {shares.map((s) => (
            <tr key={s.userId}><td>{s.name}</td><td>{s.chapters}</td><td>{s.proposals}</td><td>{(s.shareBps / 100).toFixed(1)}%</td><td>¥{s.recorded.toFixed(2)}</td></tr>
          ))}
        </tbody>
      </table>
    )}
    {shares.length > 0 && <p className="dsb-template">份额 = 一半平分 + 一半按贡献（写进正史每章 1 分，被采纳的提案每条 0.2 分）。平台目前不向作者分成，收入按当时份额记账备查。</p>}

    {canInvite && (
      <>
        <div className="dsb-linkrow">
          <select value={inviteRole} onChange={(e) => setInviteRole(e.target.value === "viewer" ? "viewer" : "co_creator")} aria-label="邀请身份">
            <option value="co_creator">邀请共创者（共同拥有、可写）</option>
            <option value="viewer">邀请围观者（只读）</option>
          </select>
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => void invite()}>生成邀请链接</Button>
        </div>
        {link && (
          <div className="dsb-linkrow">
            <input readOnly value={link} aria-label="邀请链接" onFocus={(event) => event.currentTarget.select()} />
            <Button variant="secondary" size="sm" onClick={() => void copy()}>{copied ? "已复制" : "复制"}</Button>
          </div>
        )}
        {link && <p className="dsb-template">链接 7 天内有效；对方登录后接受即加入，个人智能体会自动进编剧室。</p>}
      </>
    )}

    {error && <p className="dsb-error" role="alert">{error}</p>}
    <div className="dsb-actions">
      {myRole && (myRole !== "owner" || members.some((m) => m.role === "co_creator")) && <Button variant="ghost" onClick={() => void leave()}>退出这本书</Button>}
      <Button variant="ghost" onClick={onClose}>关闭</Button>
    </div>
  </dialog>, document.body);
}
