import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { BrainstormCard } from "../lib/api";
import { apiUrl } from "../lib/api-origin";
import { BookCover } from "./BookCover";
import { DesktopCapabilityHeading } from "./DesktopCapabilityHeading";
import { DesktopDeskAction } from "./DesktopDeskAction";
import { Button } from "./ui/Button";

/** One real story preview; detail, selection and auth stay owned by HotboardPanel. */
export function BrainstormSpotlight({ cards, loading, error, onOpen, onChoose, choosingId, chooseError, onRetry, onBrowseChange }: {
  cards: readonly BrainstormCard[]; loading: boolean; error: string | null;
  onOpen: (card: BrainstormCard) => void; onChoose: (card: BrainstormCard) => void;
  choosingId: string | null; chooseError: string | null; onRetry: () => void;
  onBrowseChange: (latest: boolean) => void;
}) {
  const [index, setIndex] = useState(0);
  const current = Math.min(index, Math.max(0, cards.length - 1));
  const card = cards[current];
  useEffect(() => { onBrowseChange(current === 0); }, [current, onBrowseChange]);
  return <>
    <DesktopCapabilityHeading artwork="brain" title="天魔脑洞" subtitle="从热点找故事"
      action={<Button variant="ghost" size="sm" className="desk-refresh" disabled={loading} onClick={() => { if (cards.length > 1) setIndex((current + 1) % cards.length); else onRetry(); }}><RefreshCw size={18} />换一条</Button>} />
    {card ? <div className="desk-brain-content">
      <button type="button" className="desk-story-cover" onClick={() => onOpen(card)} aria-label={`查看《${card.title}》的故事详情`}><BookCover src={card.imageUrl ? apiUrl(card.imageUrl) : null} title={card.title} genre={card.genre} /></button>
      <div className="desk-story-copy"><button className="desk-story-title" type="button" onClick={() => onOpen(card)}><h3>{card.title}</h3></button><span>{card.genre}</span><p>{card.premise}</p>
        <DesktopDeskAction artwork="brain" className="desk-pick" disabled={choosingId !== null} onClick={() => onChoose(card)}>{choosingId === card.id ? "正在读取…" : "用这个方向"}</DesktopDeskAction>
      </div>
      <span className="desk-note-paper" aria-hidden="true">好故事<br /><small>从一个念头开始。</small></span>
    </div> : <div className="desk-preview-state" role="status"><p>{loading ? "正在读取故事方向…" : error ? "故事方向暂时未能加载" : "先写下你的一个想法"}</p>{error && <Button variant="secondary" size="sm" className="desk-text-action" onClick={onRetry}>重新加载</Button>}</div>}
    {chooseError && <p className="desk-preview-error" role="alert">{chooseError}</p>}
  </>;
}
