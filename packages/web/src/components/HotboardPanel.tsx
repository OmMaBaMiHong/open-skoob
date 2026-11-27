import { buildBrainstormSeed } from "../lib/brainstorm-seed";
import { hotboardMetric, hotboardFreshness } from "../lib/hotboard-display";
import { hotboardItemDetails } from "./HotboardItemDetails";
import type { InspirationSource } from "../lib/api";
import { readAuth } from "../lib/auth-storage";
import { startOAuthLogin } from "../lib/account";
/**
 * HotboardPanel — 上方展示平台预生成的小说脑洞，下方保留各平台原始榜单，
 * 让用户自己寻找素材、查看改写方案，再决定是否用于创作。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { OverlayPortal } from "./OverlayPortal";
import {
  BookOpen, ChevronDown, Clapperboard, Cog, ExternalLink, Eye, Flame, Globe, Loader2, PenLine, Radar, RefreshCw, Search, Sparkles, TrendingUp, X,
} from "lucide-react";
import {
  fetchHotboards, searchHotboard, fetchBrainstormCard,
  reportBrainstormEvents, reportFunnelEvents,
  type HotboardSnapshot, type HotboardCategory, type HotboardMatch,
  type BrainstormCard,
} from "../lib/api";
import { apiUrl } from "../lib/api-origin";
import { useBrainstormCards } from "../hooks/use-brainstorm-cards";
import { BrainstormDeck } from "./BrainstormDeck";
import { BrainstormGallery } from "./BrainstormGallery";
import { BrainstormSpotlight } from "./BrainstormSpotlight";
import { useUiShell } from "../lib/ui-shell";
import { InspirationPreview } from "./InspirationPreview";
import { IconButton, IconButtonLink } from "./ui/IconButton";

/** 分类图标走统一图标库（lucide）， fiction=网文（扫榜数据源，主打频道恒第一）。 */
const CAT_ICON: Readonly<Record<string, typeof BookOpen>> = {
  fiction: BookOpen, china: Flame, entertainment: Clapperboard,
  tech: Cog, finance: TrendingUp, world: Globe,
};

/** 题材 → 轨道占位渐变（没图时的兜底，按题材稳定取色；端色令牌见 tokens.css --hotboard-track-*）。 */
const GENRE_GRADIENTS: ReadonlyArray<string> = [
  "linear-gradient(135deg, var(--hotboard-track-1) 0%, var(--hotboard-track-1-deep) 100%)",
  "linear-gradient(135deg, var(--hotboard-track-2) 0%, var(--hotboard-track-2-deep) 100%)",
  "linear-gradient(135deg, var(--hotboard-track-3) 0%, var(--hotboard-track-3-deep) 100%)",
  "linear-gradient(135deg, var(--hotboard-track-4) 0%, var(--hotboard-track-4-deep) 100%)",
  "linear-gradient(135deg, var(--hotboard-track-5) 0%, var(--hotboard-track-5-deep) 100%)",
];
function genreGradient(genre: string): string {
  let hash = 0;
  for (const ch of genre) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  return GENRE_GRADIENTS[hash % GENRE_GRADIENTS.length]!;
}

/** v3 故事世界要素（factions/locations/rules/triggers，存 fullPlan）→ 弹窗分组。 */
function caseGroups(card: BrainstormCard): ReadonlyArray<[string, ReadonlyArray<string>]> {
  const plan = (card.fullPlan ?? {}) as Record<string, unknown>;
  const read = (key: string): ReadonlyArray<string> => {
    const value = plan[key];
    return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
  };
  return ([
    ["势力", read("factions")],
    ["场景", read("locations")],
    ["世界规则", read("rules")],
    ["升级触发器", read("triggers")],
  ] as ReadonlyArray<[string, ReadonlyArray<string>]>).filter(([, values]) => values.length > 0);
}

/** 生成策略标签（fullPlan.strategyLabel，策略路由写入）。 */
function strategyLabelOf(card: BrainstormCard): string {
  if (card.strategyLabel) return card.strategyLabel;
  const value = (card.fullPlan ?? {}) as Record<string, unknown>;
  return typeof value.strategyLabel === "string" ? value.strategyLabel : "";
}

export function HotboardPanel({
  onPick,
  onScan,
  active = true,
  hotboardEnabled = true,
  brainstormEnabled = true,
  presentation = "rail",
  featuredTarget,
}: {
  /** 选中一条内容 → 变成创作方向（父级把它填进输入框）；cardId = 脑洞卡埋点/溯源透传。 */
  readonly onPick: (seed: string, cardId?: string) => void;
  readonly onScan?: () => void;
  readonly active?: boolean;
  readonly hotboardEnabled?: boolean;
  readonly brainstormEnabled?: boolean;
  readonly presentation?: "rail" | "deck" | "workspace" | "desk";
  readonly featuredTarget?: HTMLElement | null;
}) {
  const navigate = useNavigate();
  const shell = useUiShell();
  const progressiveMaterials = shell === "desktop" && presentation === "workspace" && brainstormEnabled;
  const [materialsOpen, setMaterialsOpen] = useState(false);
  const materialsEnabled = hotboardEnabled && (!progressiveMaterials || materialsOpen);
  const rawSearch = useRef<HTMLInputElement>(null);
  useEffect(() => { if (progressiveMaterials && materialsOpen) rawSearch.current?.focus(); }, [progressiveMaterials, materialsOpen]);
  const [categories, setCategories] = useState<ReadonlyArray<HotboardCategory>>([]);
  // 网文是主打频道，默认落在第一位分类（用户裁决 2026-09-10）。
  const [category, setCategory] = useState("fiction");
  const [boards, setBoards] = useState<ReadonlyArray<HotboardSnapshot>>([]);
  const [loading, setLoading] = useState(materialsEnabled);
  const [error, setError] = useState<string | null>(null);

  const [keyword, setKeyword] = useState("");
  const [matches, setMatches] = useState<ReadonlyArray<HotboardMatch> | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const loadSequence = useRef(0);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [syncNote, setSyncNote] = useState("");
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  const autoSyncBusy = useRef(false);

  /* ── 灵感方案预览 ── */
  const [previewHotTopic, setPreviewHotTopic] = useState<InspirationSource | null>(null);

  /* ── 榜单 ── */
  const load = useCallback(async (cat: string, refresh = false, silent = false) => {
    const request = ++loadSequence.current;
    if (!silent) setLoading(true);
    setError(null);
    try {
      const d = await fetchHotboards(cat, { refresh });
      if (request !== loadSequence.current) return;
      if (d.categories?.length) setCategories(d.categories);
      setBoards(d.boards ?? []);
      setSyncedAt(Date.now());
      return true;
    } catch (e) {
      if (request !== loadSequence.current) return;
      setError(e instanceof Error ? e.message : "热榜加载失败");
      // 同步失败保留上次成功结果；切分类时由 effect 清空旧分类。
      return false;
    } finally {
      if (request === loadSequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => { if (materialsEnabled) { setBoards([]); setSyncNote(""); void load(category); } return () => { ++loadSequence.current; }; }, [category, load, materialsEnabled]);

  /* ── AI 脑洞图文轨道（板块顶部；加载即记曝光，匿名计） ── */
  const brainstormRail = useRef<HTMLDivElement>(null);
  const openCaseRef = useRef(false);
  const deckAtLatest = useRef(true);
  const brainstorm = useBrainstormCards(() => active && deckAtLatest.current && !openCaseRef.current && (!brainstormRail.current || brainstormRail.current.scrollLeft < 1), brainstormEnabled);
  const brainstormCards = brainstorm.cards;
  /** 点卡先看完整案例，再决定开写。 */
  const [openCase, setOpenCase] = useState<BrainstormCard | null>(null);
  const [caseLoading, setCaseLoading] = useState(false);
  const [caseError, setCaseError] = useState<string | null>(null);
  const [caseAttempt, setCaseAttempt] = useState(0);
  const [choosingId, setChoosingId] = useState<string | null>(null);
  const [chooseError, setChooseError] = useState<string | null>(null);
  const chooseRequest = useRef(0);
  useEffect(() => () => { ++chooseRequest.current; }, []);
  useEffect(() => {
    setCaseError(null);
    if (!openCase || openCase.fullPlan !== null) { setCaseLoading(false); return; }
    let current = true;
    setCaseLoading(true);
    void fetchBrainstormCard(openCase.id)
      .then(card => { if (current) setOpenCase(card); })
      .catch(() => { if (current) setCaseError("完整脑洞读取失败，请重试。"); })
      .finally(() => { if (current) setCaseLoading(false); });
    return () => { current = false; };
  }, [openCase?.id, caseAttempt]);
  openCaseRef.current = openCase !== null;
  const syncPaused = useRef(false);
  syncPaused.current = !active || loading || Boolean(keyword.trim()) || Boolean(openCase || previewHotTopic);
  useEffect(() => {
    if (!materialsEnabled) return;
    const synchronize = async () => {
      if (document.hidden || syncPaused.current || autoSyncBusy.current) return;
      autoSyncBusy.current = true;
      try { await load(category, false, true); }
      finally { autoSyncBusy.current = false; }
    };
    const timer = window.setInterval(() => void synchronize(), 60_000);
    const onVisible = () => { void synchronize(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); window.removeEventListener("focus", onVisible); };
  }, [category, materialsEnabled, load]);
  useEffect(() => {
    if (!openCase && !previewHotTopic) return;
    const previous = document.activeElement as HTMLElement | null;
    const close = document.querySelector<HTMLButtonElement>(openCase ? ".hb-case__close" : ".insp-preview-close");
    close?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setOpenCase(null); setPreviewHotTopic(null); }
      if (event.key !== "Tab") return;
      const controls = [...document.querySelectorAll<HTMLElement>(openCase ? ".hb-case button:not(:disabled), .hb-case a[href]" : ".insp-preview button:not(:disabled), .insp-preview a[href], .insp-preview input, .insp-preview select, .insp-preview textarea")];
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", keydown);
    return () => { document.body.style.overflow = overflow; document.removeEventListener("keydown", keydown); previous?.focus({ preventScroll: true }); };
  }, [openCase, previewHotTopic]);

  /** 「用这个开写」：记「感兴趣」，组装种子透传卡 id（书↔热点溯源）。 */
  const useBrainstormCard = (card: BrainstormCard) => {
    if (!readAuth()) { startOAuthLogin(window.location.href); return; }
    void reportBrainstormEvents([{ cardId: card.id, type: "click" }]);
    onPick(buildBrainstormSeed(card), card.id);
    setOpenCase(null);
  };

  // The gallery's explicit selection uses the same complete source and auth contract as the detail dialog.
  const chooseBrainstormCard = async (card: BrainstormCard) => {
    if (choosingId) return;
    if (!readAuth()) { startOAuthLogin(window.location.href); return; }
    const request = ++chooseRequest.current;
    setChoosingId(card.id);
    setChooseError(null);
    try {
      const complete = card.fullPlan === null ? await fetchBrainstormCard(card.id) : card;
      if (request !== chooseRequest.current) return;
      if (complete.fullPlan === null) throw new Error("missing source plan");
      useBrainstormCard(complete);
    } catch {
      if (request === chooseRequest.current) setChooseError("完整故事读取失败，请重试或查看详情。你的草稿仍保留在输入台。");
    } finally { if (request === chooseRequest.current) setChoosingId(null); }
  };

  /* ── 搜索（防抖） ── */
  useEffect(() => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
    if (!materialsEnabled) return;
    let current = true;
    setSearchError(null);
    const kw = keyword.trim();
    if (!kw) { setMatches(null); setSearching(false); return; }
    setSearching(true);
    setMatches([]);
    searchTimer.current = setTimeout(() => {
      void reportFunnelEvents([{ eventType: "search", query: kw, subjectType: "hotboard" }]);
      void searchHotboard(kw)
        .then(results => { if (current) setMatches(results); })
        .catch(() => { if (current) { setMatches([]); setSearchError("搜索暂时失败，请重新输入关键词重试。"); } })
        .finally(() => { if (current) setSearching(false); });
    }, 420);
    return () => { current = false; if (searchTimer.current) clearTimeout(searchTimer.current); };
  }, [keyword, materialsEnabled]);

  /** 漏斗埋点：热点条目被使用 / 被查看（原文链接）。失败静默。 */
  const trackItem = (eventType: "item_click" | "item_view", title: string): void => {
    void reportFunnelEvents([{ eventType, subjectType: "hot_item", subjectTitle: title }]);
  };

  const liveCount = useMemo(
    () => boards.reduce((n, b) => n + (b.items?.length ?? 0), 0),
    [boards],
  );

  return (
    <div className={`hb${presentation !== "rail" ? " hb--deck" : ""}`}>
      {/* ── AI 脑洞 · 图文轨道（顶部；AI 预生成的「热点→故事切入点」，点卡即写） ── */}
      {presentation === "deck" && brainstormEnabled && <BrainstormDeck cards={brainstormCards} loading={brainstorm.loading} error={brainstorm.error} hasMore={brainstorm.hasMore} onOpen={setOpenCase} onLoadMore={() => void brainstorm.loadMore()} onRetry={() => void brainstorm.retry()} onBrowseChange={latest => { deckAtLatest.current = latest; }} />}
      {presentation === "desk" && brainstormEnabled && <BrainstormSpotlight cards={brainstormCards} loading={brainstorm.loading} error={brainstorm.error} onOpen={setOpenCase} onChoose={card => void chooseBrainstormCard(card)} choosingId={choosingId} chooseError={chooseError} onRetry={() => void brainstorm.retry()} onBrowseChange={latest => { deckAtLatest.current = latest; }} />}
      {presentation === "workspace" && brainstormEnabled && <BrainstormGallery cards={brainstormCards} loading={brainstorm.loading} error={brainstorm.error} hasMore={brainstorm.hasMore}
        shell={shell} featuredTarget={featuredTarget} onOpen={setOpenCase} onChoose={card => void chooseBrainstormCard(card)} choosingId={choosingId} chooseError={chooseError} onLoadMore={() => void brainstorm.loadMore()} onRetry={() => void brainstorm.retry()}
        onBrowseChange={latest => { deckAtLatest.current = latest; }} />}
      {presentation === "rail" && (brainstormCards.length > 0 || brainstorm.loading || brainstorm.error) && (
        <section>
          <div className="hb-rail-head" style={{ marginBottom: 8 }}>
            <div className="hb-rail-title"><Sparkles size={13} /> AI 脑洞 · 今日灵感</div>
            <div className="hb-rail-note">{brainstormCards.length > 0 && <>最近更新 {new Date(`${brainstormCards.map(card => card.batchDate).sort().at(-1)}T00:00:00+08:00`).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric" })} · </>}登录免费使用</div>
          </div>
          <div className="hb-rail" ref={brainstormRail} aria-label="全部故事灵感" onScroll={event => {
            const rail = event.currentTarget;
            if (!brainstorm.error && rail.scrollWidth - rail.clientWidth - rail.scrollLeft < 600) void brainstorm.loadMore();
          }}>
            {brainstormCards.map((card) => (
              <button key={card.id} type="button" className="hb-rail-card" onClick={() => setOpenCase(card)}>
                {card.imageUrl ? (
                  <img className="hb-rail-img" src={apiUrl(card.imageUrl)} alt="" loading="lazy" />
                ) : (
                  <div className="hb-rail-imgph" style={{ background: genreGradient(card.genre) }}>
                    {card.genre.slice(0, 2)}
                  </div>
                )}
                <div className="hb-rail-body">
                  <div className="hb-rail-t">{card.title}</div>
                  <div className="hb-rail-g">{card.synopsis?.trim() || card.premise}</div>
                  <div className="hb-rail-c">{card.genre} · {card.coreConflict}</div>
                  <div className="hb-rail-meta">
                    <span><Flame size={12} aria-hidden="true" /> 感兴趣 {card.clickCount}</span>
                    <span><PenLine size={12} aria-hidden="true" /> 已创作 {card.usedCount}</span>
                  </div>
                </div>
              </button>
            ))}
            <div className="hb-rail-more" aria-live="polite">
              {brainstorm.loading ? <span>正在加载…</span> : brainstorm.error ? <button onClick={() => void brainstorm.retry()}>{brainstorm.error}</button>
                : brainstorm.hasMore ? <button onClick={() => void brainstorm.loadMore()}>继续滑动，查看更多</button> : <span>已展示全部 {brainstormCards.length} 条灵感</span>}
            </div>
          </div>
        </section>
      )}

      {/* ── Case 详情弹窗（吸收老前端灵感详情：书名/简介/前提/主角/来源，看完再开写） ── */}
      {openCase && (<OverlayPortal enabled={shell === "desktop" || presentation === "desk"}>
        <div className={`hb-case${shell === "desktop" || presentation === "desk" ? " hb-case--desktop" : ""}`} role="dialog" aria-modal="true" aria-labelledby="brainstorm-case-title" onClick={() => setOpenCase(null)}>
          <div className="hb-case__panel" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="hb-case__close" onClick={() => setOpenCase(null)} aria-label="关闭">
              <X size={16} />
            </button>

            <div className="hb-case__body">
            {caseLoading && <p role="status">正在读取完整脑洞…</p>}
            {caseError && <p role="alert">{caseError} <button type="button" onClick={() => setCaseAttempt(value => value + 1)}>重试</button></p>}
            {/* ── 头部：封面（左）+ 书名/标签/数据（右）——对标书城榜单条目 ── */}
            <div className="hb-case__hero">
              {openCase.imageUrl ? (
                <img className="hb-case__cover" src={apiUrl(openCase.imageUrl)} alt="" />
              ) : (
                <div className="hb-case__cover is-ph" style={{ background: genreGradient(openCase.genre) }}>
                  {openCase.genre.slice(0, 2)}
                </div>
              )}
              <div className="hb-case__hero-r">
                <h3 id="brainstorm-case-title" className="hb-case__title">{openCase.title}</h3>
                <div className="hb-case__head">
                  <span className="hb-case__genre">{openCase.genre}</span>
                  {strategyLabelOf(openCase) && (
                    <span className="hb-case__strategy">{strategyLabelOf(openCase)}</span>
                  )}
                </div>
                <div className="hb-case__meta"><Flame size={12} aria-hidden="true" /> 感兴趣 {openCase.clickCount} · <PenLine size={12} aria-hidden="true" /> 已创作 {openCase.usedCount}</div>
              </div>
            </div>

            {/* ── 简介（小说简介口吻，完整展示）── */}
            <p className="hb-case__synopsis">{openCase.synopsis?.trim() || openCase.premise}</p>

            {/* ── 改写思路（生成时的结构化设定）── */}
            <dl className="hb-case__facts">
              <div><dt>导火索</dt><dd>{openCase.premise}</dd></div>
              <div><dt>主角</dt><dd>{openCase.protagonist}</dd></div>
              <div><dt>核心冲突</dt><dd>{openCase.coreConflict}</dd></div>
            </dl>
            {caseGroups(openCase).map(([label, values]) => (
              <div key={label} className="hb-case__group">
                <span className="hb-case__group-label">{label}</span>
                <div className="hb-case__group-items">
                  {values.map((value) => <em key={value}>{value}</em>)}
                </div>
              </div>
            ))}

            </div>
            <div className="hb-case__foot">
              <button type="button" className="hb-case__go" disabled={caseLoading || Boolean(caseError) || openCase.fullPlan === null} onClick={() => useBrainstormCard(openCase)}>
                <Flame size={14} /> 用这个开写
              </button>
              {openCase.originalUrl && (
                <a href={openCase.originalUrl} target="_blank" rel="noreferrer" className="hb-case__src">
                  原始热点《{openCase.originalTitle}》↗
                </a>
              )}
            </div>
          </div>
        </div>
      </OverlayPortal>)}

      {hotboardEnabled && <div className={`hb-raw${progressiveMaterials ? " hb-raw--progressive" : ""}`}>
      <div className="hb-toolbar">
      {presentation !== "rail" && <header className="hb-raw-heading">{progressiveMaterials && <BookOpen size={18} />}<h2>{progressiveMaterials ? <button type="button" aria-expanded={materialsOpen} aria-controls="hotboard-materials" onClick={() => setMaterialsOpen(value => !value)}>自己找素材<ChevronDown size={14} /></button> : "自己找素材"}</h2><p>浏览各平台榜单，挑一个你想写的题材</p></header>}
      {/* ── 头部：搜索 + 分类 ── */}
      <div className="hb-top">
        <div className="hb-search">
          <Search size={14} />
          <input
            ref={rawSearch}
            onFocus={() => { if (progressiveMaterials) setMaterialsOpen(true); }}
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            aria-label="搜索热点"
            placeholder="搜索书名、话题…"
          />
          {keyword && (
            <button className="hb-clear" aria-label="清除搜索" onClick={() => setKeyword("")}><X size={13} /></button>
          )}
          {searching && <Loader2 size={13} className="spin" />}
        </div>
        <button className="hb-refresh" aria-label="同步榜单" title="读取最新采集结果，不触发平台采集" onClick={async () => {
          setSyncNote("");
          if (progressiveMaterials && !materialsOpen) { setMaterialsOpen(true); return; }
          if (await load(category, true)) setSyncNote("已读取榜单，采集时间见各榜单");
        }} disabled={materialsEnabled && loading}>
          <RefreshCw size={14} className={loading ? "spin" : ""} /> {presentation !== "rail" ? "同步榜单" : "刷新"}
        </button>
        {/* 扫榜导流：从「看榜」到「市场分析」——网文榜的深度用法在 /scan */}
        {presentation !== "deck" && <button className="hb-refresh hb-scan-link" onClick={() => onScan ? onScan() : navigate("/scan")} title="网文榜单市场分析">
          <Radar size={13} /> 扫榜分析
        </button>}
      </div>

      </div>
      <div id={progressiveMaterials ? "hotboard-materials" : undefined} hidden={!materialsEnabled}>
      {presentation !== "rail" && <div className="hb-sync-status" role="status" title="页面每分钟读取已存榜单；平台采集由后台独立执行">{syncNote || (syncedAt ? `${new Date(syncedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })} 读取 · 采集时间见各榜单` : "正在读取榜单…")}</div>}
      {error && <div role="alert" className="hb-error">同步失败：{error}{boards.length > 0 && "，当前保留上次结果"}</div>}
      {matches ? (
        /* ── 搜索结果 ── */
        <div className="hb-matches">
          <div className="hb-sec-cap">
            <Search size={12} />
            {searching ? `正在搜索「${keyword}」…` : `「${keyword}」命中 ${matches.length} 条`}
          </div>
          {/* 跨平台检索要现抓各家榜单，实测 ~10s；只给一个小转圈用户会以为卡死 */}
          {searching ? (
            <div className="hb-skeleton">
              {Array.from({ length: 5 }, (_, i) => <div key={i} className="hb-sk-row" />)}
              <div className="hb-sk-note">
                <Loader2 size={12} className="spin" /> 正在搜索已采集的榜单…
              </div>
            </div>
          ) : searchError ? <p role="alert" className="hb-error">{searchError}</p> : matches.length === 0 ? (
            <div className="hb-empty">没有平台在讨论这个词</div>
          ) : (
            <div className="hb-match-list">
              {matches.map((m, i) => (
                <div key={`${m.boardId}-${m.item.id}-${i}`} className="hb-match-row">
                  <button
                    className="hb-match"
                    onClick={() => setPreviewHotTopic({ title: m.item.title, summary: m.item.summary, source: m.boardName, url: m.item.url, itemId:m.item.id,boardId:m.boardId })}
                  >
                    <span className="hb-match-src">{m.boardName}</span>
                    <span className="hb-match-t">{m.item.title}</span>
                    {presentation !== "deck" && m.matchedKeywords?.length ? (
                      <span className="hb-match-kw">{m.matchedKeywords.join(" · ")}</span>
                    ) : null}
                  </button>
                  <IconButton
                    size="xs"
                    className={`hb-preview-btn`}
                    onClick={() => setPreviewHotTopic({
                      title: m.item.title,
                      summary: m.item.summary,
                      source: m.boardName,
                      url: m.item.url,
                      itemId:m.item.id,boardId:m.boardId,
                    })}
                    title="查看改写方案" aria-label="查看改写方案"
                  >
                    <Eye size={14} />
                  </IconButton>
                  {presentation !== "deck" && m.item.url && (
                    <IconButtonLink
                      size="xs"
                      className={`hb-preview-btn`}
                      href={m.item.url}
                      target="_blank"
                      rel="noreferrer"
                      title="查看原文"
                      onClick={() => trackItem("item_view", m.item.title)}
                    >
                      <ExternalLink size={12} />
                    </IconButtonLink>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* ── 分类 ── */}
          <div className="hb-cats" aria-label="榜单分类">
            {categories.map((c) => (
              <button
                key={c.id}
                className={`hb-cat ${category === c.id ? "is-on" : ""}`}
                aria-pressed={category === c.id}
                disabled={presentation !== "rail" && loading}
                onClick={() => setCategory(c.id)}
              >
                {(() => {
                  const CatIcon = CAT_ICON[c.id] ?? BookOpen;
                  return <CatIcon size={13} aria-hidden="true" />;
                })()}
                {c.name}
                {presentation !== "deck" && <em>{c.boardIds.length}</em>}
              </button>
            ))}
            {presentation !== "deck" && liveCount > 0 && <span className="hb-live">{liveCount} 条在榜</span>}
          </div>

          {/* ── 平台榜单卡片 ── */}
          {loading && boards.length === 0 ? (
            <div className="hb-grid">
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i} className="hb-card hb-card--sk">
                  <div className="hb-sk-row is-title" />
                  {Array.from({ length: 5 }, (_, j) => <div key={j} className="hb-sk-row" />)}
                </div>
              ))}
            </div>
          ) : (
            <div className="hb-grid">
              {!boards.length && !error && <p className="hb-empty">该分类暂无已采集榜单</p>}
              {boards.map((b) => (
                <BoardCard
                  key={b.id}
                  board={b}
                  compact={presentation !== "rail"}
                  onPick={(t, summary) => { const item = b.items?.find(item => item.title === t); setPreviewHotTopic({ title: t, summary, source: b.name, url: item?.url, boardId: b.id, itemId: item?.id }); }}
                  onPreview={setPreviewHotTopic}
                />
              ))}
            </div>
          )}
        </>
      )}
      </div>
      </div>}
          {/* 灵感方案预览 */}
          {previewHotTopic && (
            <InspirationPreview
              hotTopic={previewHotTopic}
              onClose={() => setPreviewHotTopic(null)}
              onUsePlan={(plan) => {
                const seed = `根据已确认脑洞创作原创小说。书名：${plan.bookTitle || "待定"}\n简介：${plan.synopsis || plan.premise}\n参考来源：${previewHotTopic.title}\n\n题材：${plan.genre.join(" / ")}\n核心冲突：${plan.coreConflict}\n主角设定：${plan.protagonist}\n故事前提：${plan.premise}`;
                onPick(seed);
                setPreviewHotTopic(null);
              }}
            />
          )}
    </div>
  );
}

export function BoardCard({
  board, onPick, onPreview, compact = false,
}: {
  readonly board: HotboardSnapshot;
  readonly compact?: boolean;
  readonly onPick: (title: string, summary?: string) => void;
  readonly onPreview: (source: InspirationSource) => void;
}) {
  const items = board.items ?? [];
  const freshness = hotboardFreshness(board.updatedAt);
  return (
    <div className={`hb-card ${compact ? "hb-card--compact" : ""} ${board.error ? "is-err" : ""}`}>
      <header className="hb-card-h">
        <div className="hb-card-heading"><span className="hb-card-t">{board.name}</span>{compact && <time className={`hb-collected${freshness.stale ? " is-old" : ""}`} dateTime={freshness.dateTime}>{freshness.text}{freshness.stale && " · 采集较早"}</time>}</div>
        {!compact && board.status === "cache" && <span className="hb-card-st">缓存</span>}
        {board.home && (
          <a className="hb-card-go" href={board.home} target="_blank" rel="noreferrer" title="去平台">
            <ExternalLink size={11} />
          </a>
        )}
      </header>
      {board.error && items.length === 0 ? (
        <div className="hb-card-err">抓取失败</div>
      ) : items.length === 0 ? (
        <div className="hb-card-err">暂无数据</div>
      ) : (
        <ol className="hb-list">
          {items.slice(0, 8).map((it, i) => {
            const isFiction = board.domain === "fiction";
            const metric = hotboardMetric(it);
            const details = hotboardItemDetails(it).filter(detail=>/^(作者|分类)：/u.test(detail));
            const source: InspirationSource = {title:it.title,summary:it.summary,source:board.name,url:it.url,itemId:it.id,boardId:board.id,domain:isFiction?"fiction":"news",
                        sourceMetrics:{rank:i+1,heat:it.heat,heatLabel:it.heatLabel,domain:isFiction?"fiction":"news",
                          metrics:Object.fromEntries(Object.entries(it.meta ?? {}).filter((entry):entry is [string,string|number]=>["author","category","tags","status","wordCount","metricLabel","update","rating","ratingCount"].includes(entry[0]) && ["string","number"].includes(typeof entry[1])))}};
            return (
            <li key={it.id || i}>
              <div className="hb-item-row">
                <button className="hb-item" onClick={() => { void reportFunnelEvents([{ eventType: "item_click", subjectType: "hot_item", subjectTitle: it.title }]); if (compact) onPreview(source); else onPick(it.title, it.summary); }} title={compact ? "查看改写方案" : "用这条开写"}>
                  <span className={`hb-rank ${i < 3 ? "is-hot" : ""}`}>{i + 1}</span>
                  <span className="hb-item-content">
                    <span className="hb-item-t" title={it.title}>{it.title}</span>
                    {details.length>0 && <span className="hb-item-details hb-item-brief" title={details.join(" · ")}>{details.map(detail=><span key={detail}>{compact ? detail.replace(/^(作者|分类)：/u, "") : detail}</span>)}</span>}
                  </span>
                  {metric && <span className="hb-heat" title={metric.raw}><strong>{metric.value}</strong><span>{metric.label}</span></span>}
                </button>
                <div className="hb-item-actions">
                  {(
                    <IconButton
                      size="xs"
                      className={`hb-preview-btn`}
                      onClick={() => onPreview(source)}
                      title="查看改写方案" aria-label="查看改写方案"
                    >
                      <Eye size={14} />
                    </IconButton>
                  )}

                </div>
              </div>
            </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
