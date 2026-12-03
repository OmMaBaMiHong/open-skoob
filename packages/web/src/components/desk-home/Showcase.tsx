import { Button, buttonClass } from "../ui/Button";
/** 书房的展示区：脑洞轨道、天王模板书架、专家团、天魔扫榜、模型评测。都用真实接口，缺数据显示空态。 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ArrowRight, BarChart3, ChevronRight, Copy, Flame, Gauge, RefreshCw, Sparkles, Users } from "lucide-react";
import { fetchAgentTeamSummaries, fetchBrainstormCard, fetchHotboards, fetchModelEvalReport, fetchModelEvalReports, type BrainstormCard, type HotboardSnapshot } from "../../lib/api";
import { apiUrl } from "../../lib/api-origin";
import { readAuth } from "../../lib/auth-storage";
import { startOAuthLogin } from "../../lib/account";
import { buildBrainstormSeed } from "../../lib/brainstorm-seed";
import { createResourceHref } from "../../lib/create-resources";
import { uiShellHref } from "../../lib/ui-shell";
import { hueOf } from "../../lib/sim-theater";
import { useBrainstormCards } from "../../hooks/use-brainstorm-cards";
import { bookTemplateState } from "../../lib/book-template-state";
import { SIX_MASTER_TEAM } from "../../types/teams";
import { AgentAvatar } from "../simulation/AgentAvatar";
import { BookCover } from "../BookCover";
import type { DesktopBookTemplate, TemplateSection } from "../DesktopTemplateCard";
import { AURORA, reducedMotion, ripple, tilt, useShader } from "./effects";

/** 封面图加载失败时退到统一兜底封面，不留白块。 */
export function SafeCover({ src, title, genre }: { src: string | null; title: string; genre?: string }) {
  const [failed, setFailed] = useState(false);
  return src && !failed ? <img src={src} alt="" decoding="async" onError={() => setFailed(true)} draggable={false} /> : <BookCover src={null} title={title} genre={genre ?? null} />;
}

const useInterval = (fn: () => void, ms: number, on: boolean) => {
  const saved = useRef(fn); saved.current = fn;
  useEffect(() => { if (!on || reducedMotion()) return; const id = window.setInterval(() => saved.current(), ms); return () => clearInterval(id); }, [ms, on]);
};

/* ── 今日脑洞：无缝自动滚动，悬停暂停 + 3D 倾斜，点击带进输入台 ── */
export function BrainstormRail({ onSeed }: { onSeed: (seed: string, cardId: string) => void }) {
  const { search } = useLocation();
  const brainstorm = useBrainstormCards(() => true);
  const [busy, setBusy] = useState<string | null>(null);
  const cards = brainstorm.cards;
  const choose = async (card: BrainstormCard) => {
    if (!readAuth()) { startOAuthLogin(window.location.href); return; }
    setBusy(card.id);
    try { const full = card.fullPlan === null ? await fetchBrainstormCard(card.id) : card; onSeed(buildBrainstormSeed(full), card.id); }
    finally { setBusy(null); }
  };
  const loop = cards.length > 5 ? [...cards, ...cards] : cards;
  return <section className="dh-tile dh-brain">
    <header className="dh-head"><span className="dh-ic" data-tone="ember"><Flame size={13} /></span><h2>今日脑洞</h2><p>从热点长出来的故事方向</p>
      <span className="dh-head-r"><button type="button" className="dh-link" onClick={() => void brainstorm.retry()}><RefreshCw size={12} />换一批</button><Link className="dh-link" to={uiShellHref(createResourceHref("hot", search), search)}>全部<ChevronRight size={12} /></Link></span></header>
    {cards.length ? <div className={`dh-marquee${cards.length > 5 ? " is-loop" : ""}`}><div className="dh-mq">
      {loop.map((card, i) => <button type="button" key={`${card.id}-${i}`} className="dh-cv" aria-hidden={i >= cards.length || undefined} tabIndex={i >= cards.length ? -1 : 0}
        onMouseMove={tilt.onMouseMove} onMouseLeave={tilt.onMouseLeave} onClick={e => { ripple(e, e.currentTarget.querySelector<HTMLElement>(".dh-tilt")!); void choose(card); }}>
        <span className="dh-tilt"><SafeCover src={card.imageUrl ? apiUrl(card.imageUrl) : null} title={card.title} genre={card.genre} /><span className="dh-glare" /><span className="dh-use"><Sparkles size={12} />{busy === card.id ? "读取中…" : "开新书"}</span></span>
        <b>{card.title}</b><small>{card.genre}</small>
      </button>)}
    </div></div> : <p className="dh-empty">{brainstorm.loading ? "正在读取今日脑洞…" : brainstorm.error ?? "今天还没有新脑洞"}</p>}
  </section>;
}

/* ── 天王模板：3D 书架自动旋转，悬停暂停，点书转到中间 ── */
export function TemplateShelf<T extends DesktopBookTemplate>({ templates, onOpen, onUse, onPending, useBusy, useError }: {
  templates: readonly T[]; onOpen: (book: T, section: TemplateSection) => void; onUse: (book: T) => void; onPending: (book: T) => void; useBusy: string | null;
  useError?: { bookId: string; message: string; blocked: boolean } | null;
}) {
  const { search } = useLocation();
  const aurora = useRef<HTMLCanvasElement>(null); useShader(aurora, AURORA);
  const books = useMemo(() => templates.slice(0, 9), [templates]);
  const [i, setI] = useState(0), [hover, setHover] = useState(false);
  useInterval(() => setI(v => (v + 1) % Math.max(1, books.length)), 2800, !hover && books.length > 1);
  const current = books[i];
  const state = current ? bookTemplateState(current) : null;
  return <div className="dh-tile dh-tpl" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
    <canvas ref={aurora} aria-hidden="true" />
    <header className="dh-head"><span className="dh-ic" data-tone="teal" title="天王模板"><Copy size={13} /></span><h2 className="dh-tpl-title" key={current?.id} title={current?.title}>{current?.title ?? "天王模板"}</h2><p>{templates.length ? `天王模板 · ${templates.length} 本` : "正在读取可用模板"}</p>
      <span className="dh-head-r">{books.length > 1 && <button type="button" className="dh-link" aria-label="换一本模板" onClick={e => { ripple(e); setI(v => (v + 1) % books.length); }}><RefreshCw size={12} />换一本</button>}<Link className="dh-link" to={uiShellHref(createResourceHref("book", search), search)}>全部<ChevronRight size={12} /></Link></span></header>
    <div className="dh-flow">{books.map((book, k) => {
      let d = k - i; const n = books.length; if (d > n / 2) d -= n; if (d < -n / 2) d += n; const a = Math.abs(d);
      return <button type="button" key={book.id} className="dh-bk" aria-label={a ? `切换到《${book.title}》` : `查看《${book.title}》模板`} tabIndex={a ? -1 : 0}
        style={{ transform: `translateX(${d * 50}px) rotateY(${-d * 34}deg) translateZ(${-a * 40}px) scale(${a ? .84 : 1.06})`, zIndex: 10 - a, opacity: a > 2 ? 0 : 1, filter: a ? "saturate(.7) brightness(.96)" : "none" }}
        onClick={e => { ripple(e); if (a) setI(k); else onOpen(book, "overview"); }}><SafeCover src={book.coverUrl ? apiUrl(book.coverUrl) : null} title={book.title} genre={book.genre} /></button>;
    })}</div>
    <footer className="dh-foot">{current && <><p className="dh-flow-cap"><span className="dh-tpl-status">{state!.label}</span>{current.author && <small> · {current.author}</small>}</p>
      <Button surface="desk" className="dh-tpl-action" disabled={useBusy !== null || (current.ready && (current.canUse === false || (useError?.bookId === current.id && useError.blocked)))} onClick={e => { ripple(e); if (current.ready) onUse(current); else onPending(current); }}>{useBusy === current.id ? "正在选用…" : state!.actionLabel}<ArrowRight size={12} /></Button></>}</footer>
    {current && useError?.bookId === current.id && <p className="dh-err" role="alert">{useError.message}</p>}
  </div>;
}

/* ── 专家团：头像绕圈，自动换团，可手动换 ── */
type Team = { id: string; name: string; count: number; note: string; members: { name: string; role: string; agentType?: string; portraitUrl?: string | null }[] };
export function TeamOrbit() {
  const { search } = useLocation();
  const [teams, setTeams] = useState<Team[]>([]);
  const [idx, setIdx] = useState(0), [hover, setHover] = useState(false);
  useEffect(() => {
    let alive = true;
    const builtin: Team = { id: SIX_MASTER_TEAM.id, name: SIX_MASTER_TEAM.name, count: SIX_MASTER_TEAM.members.length, note: "内置 · 分工协作", members: SIX_MASTER_TEAM.members.map(m => ({ name: m.name, role: m.role })) };
    setTeams([builtin]);
    if (!readAuth()) return;
    fetchAgentTeamSummaries().then(list => {
      const picked = list.filter(t => t.agentCount > 0).slice(0, 4);
      if (alive) setTeams([...picked.map(t => ({
        id: t.bookId, name: `《${t.title}》专家团`, count: t.agentCount,
        note: t.sourceScope?.analyzedChapters != null ? `已分析 ${t.sourceScope.analyzedChapters} 章` : "作品角色", members: [],
      })), builtin]);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  useInterval(() => setIdx(v => (v + 1) % Math.max(1, teams.length)), 5200, !hover && teams.length > 1);
  const team = teams[idx % Math.max(1, teams.length)];
  const href = uiShellHref(team ? `/agents?team=${encodeURIComponent(team.id)}` : "/agents", search);
  return <div className="dh-tile dh-team" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
    <header className="dh-head"><span className="dh-ic" data-tone="rose" title="专家团"><Users size={13} /></span><h2 key={team?.id} className="dh-team-title" title={team?.name}>{team?.name ?? "专家团"}</h2>
      {teams.length > 1 && <button type="button" className="dh-link" onClick={e => { ripple(e); setIdx(v => (v + 1) % teams.length); }}><RefreshCw size={12} />换一个</button>}</header>
    {team && <>
      <p className="dh-team-sub">{team.count} 个智能体 · {team.note}</p>
      {!team.members.length && <p className="dh-empty">打开专家团查看成员</p>}
      <div className="dh-faces" key={team.id}>{team.members.slice(0, 5).map((m, k) => <span key={m.name + k} className="dh-face" style={{ animationDelay: `${k * 60}ms` }} title={m.name}>
        <AgentAvatar name={m.name} hue={hueOf(m.name)} agentType={m.agentType} portraitUrl={m.portraitUrl ?? undefined} size="md" /><b>{m.name}</b></span>)}</div>
    </>}
    <footer className="dh-foot"><span className="dh-dots">{teams.map((t, k) => <i key={t.id} className={k === idx % teams.length ? "is-on" : ""} />)}</span><Link to={href} className={buttonClass({ surface: "desk" })} onClick={e => ripple(e)}>召唤<ArrowRight size={12} /></Link></footer>
  </div>;
}

/* ── 天魔扫榜：真实榜单前三纵向滚动，悬停暂停 ── */
export function ScanTicker() {
  const { search } = useLocation();
  const [boards, setBoards] = useState<readonly HotboardSnapshot[]>([]);
  useEffect(() => { let alive = true; fetchHotboards("fiction").then(r => { if (alive) setBoards(r.boards); }).catch(() => undefined); return () => { alive = false; }; }, []);
  const rows = boards.flatMap(b => b.items.slice(0, 3).map((item, k) => ({ board: b.name.split("·").slice(1).join("·") || b.name, rank: k + 1, title: item.title, id: `${b.id}-${k}` })));
  return <div className="dh-tile dh-scan">
    <header className="dh-head"><span className="dh-ic" data-tone="blue"><BarChart3 size={13} /></span><h2>天魔扫榜</h2><span className="dh-livetag">实时</span>
      <Link className="dh-link" to={uiShellHref(createResourceHref("scan", search), search)}>报告<ChevronRight size={12} /></Link></header>
    {rows.length ? <div className="dh-ticker"><div className={`dh-tk${rows.length > 4 ? " is-loop" : ""}`}>{[...rows, ...(rows.length > 4 ? rows : [])].map((r, k) =>
      <Link key={r.id + k} to={uiShellHref(createResourceHref("scan", search), search)} className="dh-row" tabIndex={k >= rows.length ? -1 : 0}><span className="dh-rank" data-rank={r.rank}>{r.rank}</span><b>{r.title}</b><small>{r.board}</small></Link>)}</div></div>
      : <p className="dh-empty">正在读取榜单…</p>}
  </div>;
}

/* ── 模型评测：最新一期总分前五，条形依次长出，悬停重播 ── */
export function ModelEvalMini() {
  const { search } = useLocation();
  const [report, setReport] = useState<{ slug: string; title: string; models: { name: string; total: number }[] } | null>(null);
  const [play, setPlay] = useState(0);
  const [previewSlug, setPreviewSlug] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    fetchModelEvalReports().then(list => {
      const latest = [...list.reports].sort((a, b) => b.periodNumber - a.periodNumber)[0]; if (!latest) return;
      if (alive) setReport({ slug: latest.slug, title: `${latest.period} · ${latest.title.split("·").pop()?.trim() ?? ""}`, models: [] });
    }).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    if (!report || previewSlug !== report.slug) return;
    let alive = true;
    fetchModelEvalReport(report.slug).then(detail => {
      const models = detail.models.map(m => ({ name: String(m.short ?? m.name ?? ""), total: Number(m.total ?? 0) }))
        .filter(m => m.name && m.total).sort((a, b) => b.total - a.total).slice(0, 5);
      if (alive) setReport(previous => previous ? { ...previous, models } : previous);
    }).catch(() => { if (alive) setPreviewSlug(null); });
    return () => { alive = false; };
  }, [previewSlug, report?.slug]);
  const max = Math.max(1, ...(report?.models.map(m => m.total) ?? [1]));
  const [grown, setGrown] = useState(false);
  useEffect(() => { setGrown(false); const id = window.setTimeout(() => setGrown(true), 60); return () => clearTimeout(id); }, [play, report?.slug]);
  return <div className="dh-tile dh-eval" onMouseEnter={() => setPlay(v => v + 1)}>
    <header className="dh-head"><span className="dh-ic" data-tone="amber"><Gauge size={13} /></span><h2>模型评测</h2><p>{report?.title ?? "天魔评测"}</p>
      <Link className="dh-link" to={uiShellHref(report ? `/model-eval/${encodeURIComponent(report.slug)}` : "/model-eval", search)}>详情<ChevronRight size={12} /></Link></header>
    {report?.models.length ? <div className="dh-bars">{report.models.map((m, k) => <div key={m.name} className="dh-bar"><span title={m.name}>{m.name}</span><i><b style={{ width: grown ? `${m.total / max * 100}%` : 0, transitionDelay: `${k * 90}ms` }} /></i><em>{m.total.toFixed(1)}</em></div>)}</div>
      : <p className="dh-empty">{report && previewSlug !== report.slug ? <Button surface="desk" onClick={() => setPreviewSlug(report.slug)}>查看这期评测</Button> : "正在读取评测…"}</p>}
  </div>;
}
