/**
 * InvitePage —— 共创邀请落地页（/invite/:token，登录后可见）。
 *
 * 看清是哪本书、谁邀请、以什么身份加入，再决定接不接受。接受后个人智能体
 * 自动进这本书的编剧室，书出现在「我的书库」里。
 */
import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { acceptBookInvite, fetchBookInvite, BOOK_ROLE_LABEL, type BookInviteView } from "../lib/api";
import { Button } from "../components/ui/Button";

export function InvitePage() {
  const { token = "" } = useParams();
  const navigate = useNavigate();
  const [invite, setInvite] = useState<BookInviteView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchBookInvite(token)
      .then((v) => { if (!cancelled) setInvite(v); })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : "邀请已过期或不存在"); });
    return () => { cancelled = true; };
  }, [token]);

  const accept = async () => {
    setBusy(true);
    try {
      const { bookId } = await acceptBookInvite(token);
      navigate(`/library/${encodeURIComponent(bookId)}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加入失败");
      setBusy(false);
    }
  };

  return (
    <main style={{ maxWidth: 520, margin: "48px auto", padding: "0 16px" }}>
      {error && <p role="alert">{error}</p>}
      {!error && !invite && <p>正在读取邀请…</p>}
      {invite && (
        <section>
          <h1 style={{ fontSize: 22, marginBottom: 8 }}>{invite.inviter} 邀请你共创《{invite.title}》</h1>
          <p style={{ opacity: .8, lineHeight: 1.7 }}>
            {invite.genre ? `${invite.genre} · ` : ""}已有 {invite.members} 位成员 · 你将以「{BOOK_ROLE_LABEL[invite.role]}」身份加入。
            {invite.role === "co_creator"
              ? " 共创者和发起人共同拥有这本书：在编剧室里讨论、轮值当主笔、提异议和表决、开支线。"
              : " 围观者可以看正文和编剧室群聊，不能改。"}
            你的个人智能体会一起进编剧室，你不在时它按你的画像参与讨论（不会替你投票）。
          </p>
          {invite.myRole
            ? (
              <p>你已经是这本书的{BOOK_ROLE_LABEL[invite.myRole]}。
                <Button variant="secondary" size="sm" onClick={() => navigate(`/library/${encodeURIComponent(invite.bookId)}`)}>打开这本书</Button>
              </p>
            )
            : <Button variant="primary" disabled={busy} onClick={() => void accept()}>{busy ? "加入中…" : "接受邀请"}</Button>}
        </section>
      )}
    </main>
  );
}
