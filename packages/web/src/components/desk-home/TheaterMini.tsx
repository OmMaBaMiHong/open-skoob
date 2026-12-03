import { Button, buttonClass } from "../ui/Button";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Play } from "lucide-react";
import { fetchChatMessages, fetchChatSessions, type BookSummary, type ChatMessageDto, type ChatSessionDto } from "../../lib/api";
import { uiShellHref } from "../../lib/ui-shell";
import { hueOf } from "../../lib/sim-theater";
import { AgentAvatar } from "../simulation/AgentAvatar";
import { reducedMotion, ripple, SPOTLIGHT, useShader } from "./effects";

/** 剧场浓缩窗：最近一场推演的最后几句台词逐字播放，背景是跟随鼠标的追光着色器。 */
export function TheaterMini({ books }: { books: readonly BookSummary[] }) {
  const { search } = useLocation();
  const spot = useRef<HTMLCanvasElement>(null);
  useShader(spot, SPOTLIGHT);
  const [scene, setScene] = useState<{ book: BookSummary; session: ChatSessionDto; lines: ChatMessageDto[] } | null>(null);
  const [checked, setChecked] = useState(false);
  const book = books.find(item => item.creationMode === "conversation") ?? books.find(item => item.kind !== "short");
  const [previewBookId, setPreviewBookId] = useState<string | null>(null);
  useEffect(() => {
    setScene(null); setChecked(false);
    if (!book || previewBookId !== book.id) return;
    let alive = true;
    void fetchChatSessions(book.id).then(list => [list.map(session => ({ book, session }))]).catch(() => [])
      .then(async groups => {
        const latest = groups.flat().filter(x => x.session.messageCount > 0).sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt))[0];
        if (!latest) return;
        const messages = await fetchChatMessages(latest.book.id, latest.session.uid, { afterSeq: Math.max(0, latest.session.lastSeq - 8) }).catch(() => []);
        const lines = messages.filter(m => m.senderKind === "agent" && m.content.trim()).slice(-3);
        if (alive) setScene({ ...latest, lines });
      })
      .finally(() => { if (alive) setChecked(true); });
    return () => { alive = false; };
  }, [book?.id, previewBookId]);

  const [li, setLi] = useState(0), [shown, setShown] = useState(0);
  const line = scene?.lines[li];
  useEffect(() => {
    if (!line) return;
    const text = line.content.replace(/\s+/g, " ");
    if (reducedMotion()) { setShown(text.length); return; }
    setShown(0);
    let k = 0, timer = 0;
    const tick = () => { k += 1; setShown(k); timer = window.setTimeout(k >= text.length ? () => setLi(i => (i + 1) % scene!.lines.length) : tick, k >= text.length ? 2600 : 60); };
    tick();
    return () => clearTimeout(timer);
  }, [line?.id]);

  const href = uiShellHref(scene ? `/conversation/${encodeURIComponent(scene.book.id)}` : "/create?mode=theater", search);
  return <div className="dh-tile dh-theater">
    <canvas ref={spot} aria-hidden="true" />
    <p className="dh-kick is-dark"><span className="dh-live" />{scene ? `剧场 · ${scene.session.title}` : "仿真剧场"}</p>
    <h3 title={scene?.book.title}>{scene ? `《${scene.book.title}》` : checked ? "还没有推演场次" : previewBookId ? "正在读取场次…" : book ? `《${book.title}》` : "还没有剧场作品"}</h3>
    {line ? <div className="dh-line"><AgentAvatar name={line.senderName} hue={hueOf(line.senderName)} size="sm" />
      <p><b>{line.senderName}</b><span>{line.content.replace(/\s+/g, " ").slice(0, shown)}<span className="dh-cur is-warm" /></span></p></div>
      : <p className="dh-dim">{checked ? "开一场新戏，让角色带着记忆同台推演。" : ""}</p>}
    {book && previewBookId !== book.id && <Button surface="deskGlass" onClick={() => setPreviewBookId(book.id)}>查看这本书的剧场</Button>}
    <footer className="dh-foot">{scene && <span className="dh-dim">{scene.session.roundCount ?? 0} 轮 · {scene.session.members.length} 位角色</span>}
      <Link to={href} className={buttonClass({ surface: "deskGlass" })} onClick={e => ripple(e)}><Play size={13} />{scene ? "进剧场" : "开一场"}</Link></footer>
  </div>;
}
