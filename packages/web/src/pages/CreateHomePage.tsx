import { readModelChoice } from "../lib/model-choice";
import { ModelErrorNotice } from "../components/ModelErrorNotice";
import { useDragToScroll } from "../components/useDragToScroll";
import { summonBookSource } from "../lib/selected-book-skill.js";
import { hasNovelSource } from "../lib/workbench-chat";
/**
 * CreateHomePage —— 创作首页。
 *
 * 三大类模板：
 * 1. 天王模板（小说书籍）— 可按流派筛选
 * 2. 流派模板（流派设定）— 不是书，是流派世界观
 * 3. 智能体模板（角色卡）— 各种角色设定
 *
 * 布局：共享侧栏 + 上方素材浏览 + 底部创作输入台
 */
import { useState, useEffect, useRef, useMemo } from "react";
import { createPortal } from "react-dom";
import { OverlayPortal } from "../components/OverlayPortal";
import { Link, useNavigate, useSearchParams, useLocation } from "react-router-dom";
import {
  BarChart3, BookOpen, Bot, Check, ChevronDown, Clapperboard, Coins, Flame, Globe, Image, Layers, Loader2, Lock, MessagesSquare, PenLine, Plus, Radar, Search, Wand2, X, Zap,
} from "lucide-react";
import {
  fetchTianwangCatalog, startSourceDeconstruction,
  fetchAgentPrototypeDetail, fetchAgentPrototypes, fetchAgentProfile, fetchBrainstormCardPage,
  fetchDeconReuseOffers, purchaseDeconReuse,
  ApiError, unlockInfoFromError,
  type BookUnlockInfo,
  type TianwangCatalog, type TianwangDeconstructionStatus,
  type CapabilityRef, type DeconReuseOffer,
} from "../lib/api";
import { BookUnlockDialog } from "../components/BookUnlockCard";
import { Composer } from "../components/Composer";
import { CreateFeatureRail } from "../components/CreateFeatureRail";
import { ProductEntryRail } from "../components/ProductEntryRail";
import { CreationCapabilityHero } from "../components/CreationCapabilityHero";
import { RecentAgentSessionsTrigger } from "../components/agent/RecentAgentSessions";
import { Button, buttonClass } from "../components/ui/Button";
import { Chip } from "../components/ui/Chip";
import { DetailModal, GenreTeamDetail } from "../components/GenreTeamDetail";
import { AgentMarkdown } from "../components/agent/AgentMarkdown";
import { genreTeamOf } from "../types/teams";
import { EMPTY_SUMMON, type Summoned, type PendingFile } from "../types/composer";
import { useComposerData } from "../hooks/use-composer-data";
import { useTianwangBook } from "../lib/api";
import { HotboardPanel } from "../components/HotboardPanel";
import { fallbackCoverArt } from "../lib/fallback-cover";
import { AUTH_CHANGED_EVENT } from "../lib/auth-storage";
import "../styles/home-brand.css";
import { useUiShell, uiShellHref } from "../lib/ui-shell";
import { bookTemplateState, prioritizeBookTemplates } from "../lib/book-template-state";
import { LiquidSurface } from "../components/LiquidSurface";
import { DeskHome } from "../components/desk-home/DeskHome";
import { TemplateBookDetail } from "../components/TemplateBookDetail";
import { TemplateBookActionsDialog, type TemplateBookAction } from "../components/TemplateBookActions";
import { prepareTemplateBookCreation } from "../lib/template-book-creation";
import type { TemplateSection } from "../components/DesktopTemplateCard";
import type { BookGraphPreview } from "../lib/book-graph-preview";
import { CREATE_RESOURCES as MAIN_TABS, createResourceFromQuery, isCreateResource, appendCreationSeed, type CreateResource as MainTab } from "../lib/create-resources";
import { ModelEvalPage } from "./ModelEvalPage";
import { ScanPanel } from "../components/ScanPanel";
import {
  MODE_TO_BACKEND, supportsAutoRun, AUTO_RUN_WARNINGS,
  type CreationMode, type CreationStrategy,
} from "../types/creation-loop";
import { useMembership } from "../hooks/use-membership";
import { useFeatureAllowed } from "../hooks/use-features";
import { readAuth, getVisitorId } from "../lib/auth-storage";
import { apiUrl } from "../lib/api-origin";
import { agentTypeOf } from "../types/experts";
import { startOAuthLogin } from "../lib/account";
import { useGeneralDraft } from "../hooks/use-general-draft";
import { readOAuthDraft, useOAuthDraft } from "../hooks/use-oauth-draft";
import { sendHomeAgent } from "../lib/home-agent";
import { matchDeconstructionTemplates, type DeconstructionTemplateMatch } from "../lib/deconstruction-template-match";
import { DeconstructionTemplateMatchDialog } from "../components/DeconstructionTemplateMatchDialog";
import { PredefinedBookRewardDialog } from "../components/PredefinedBookRewardDialog";
import { BlockWallBackground } from "../components/BlockWallBackground";
import { addTemplateResourceCapability, hasTemplateResourceCapability, templateResourceCapability } from "../lib/template-resource-capabilities";

/** 三个模式只是入口 UI，落到后端就是 approvalPolicy 一个字段。 */
// 展示信息在 types/creation-loop 的 CREATION_MODE_META —— 作品库要用同一份。
// 「全自动」不在这排：它只是把审阅闸门关掉，是引导/剧场的一个开关，不是第四条路。

/*
 * 模式图标走统一图标库（lucide），不再用 META 里的 emoji——
 * 首页分段条、作品库卡片的图标必须同一套线条风格。
 */
const MODE_ICONS = {
  guided: PenLine,
  conversation: MessagesSquare,
  film: Clapperboard,
} as const;

const GUIDE_EXAMPLES = [
  "写一个想法，或先选上面的故事方向……",
];
const WEB_GUIDE_EXAMPLES = [
  "写一个结局反转三次的规则怪谈短篇……",
  "诡秘复苏的世界里，修仙者靠吞噬禁忌续命……",
  "我继承了一间只能深夜营业的当铺，客人都不是活人……",
  "上传一本小说，提炼它的世界观、角色与故事骨架……",
];

/* ── 类型 ── */
export interface BookTemplate {
  readonly id: string;
  readonly kind: "book";
  readonly title: string;
  readonly author: string;
  readonly genre: string;
  readonly tags: ReadonlyArray<string>;
  readonly description: string;
  /**
   * 已拆 = 有世界观/大纲/角色/技法资产可直接二创；
   * 未拆 = 只有书目条形，要先拆书才能用。两者能做的事完全不同，必须分开展示。
   */
  readonly ready: boolean;
  /**
   * 拆书状态。「拆书中」也要显示——一本书只要存在就该在天王模板里看得见，
   * 不能用是可以的，看不见不行。
   */
  readonly status: TianwangDeconstructionStatus;
  /** 书目 slug —— 「使用」接口按它取图谱/专家团/母本。 */
  readonly slug: string;
  /** 拆书产物 id（ready 时有），二创时按它引用母本。 */
  readonly sourceId?: string;
  readonly cloudOrigin?: string;
  readonly graphId?: string;
  readonly canUse?: boolean;
  readonly visibility?: "public" | "private";
  readonly unlockPriceYuan?: number;
  readonly unlocked?: boolean;
  readonly bountyYuan?: number;
  /** asset 表数字主键，用于封面 API */
  readonly assetId?: string | null;
  /** 封面地址（短期签名）——列表接口随模板一并返回，就是模板数据的一部分 */
  readonly coverUrl?: string | null;
}

interface GenreTemplate {
  readonly id: string;
  readonly kind: "genre";
  readonly status?: "not_started" | "ready";
  readonly bountyYuan?: number;
  readonly bountyAssetId?: string;
  readonly resourceVersion?: number;
  readonly name: string;
  readonly tags: ReadonlyArray<string>;
  readonly description: string;
  /** asset 表数字主键，用于封面 API */
  readonly assetId?: string | null;
  /** 封面地址（短期签名）——列表接口随模板一并返回。 */
  readonly coverUrl?: string | null;
}

interface AgentTemplate {
  readonly id: string;
  readonly kind: "agent";
  readonly name: string;
  readonly role: string;
  readonly tags: ReadonlyArray<string>;
  readonly description: string;
  /** 天王分身正文（asset_content 的 ARCHETYPE.md），详情弹层按 Markdown 展示 */
  readonly content?: string;
  /** asset 表数字主键，用于封面 API */
  readonly assetId?: string | null;
  /** 封面地址（短期签名）——列表接口随模板一并返回。 */
  readonly coverUrl?: string | null;
  /** 业务分类（智能体九类 slug），入库字段，随接口返回 */
  readonly category?: string | null;
  /** 户口状态：not_started=空壳征稿中（虚位以待），ready=正文就绪 */
  readonly status?: "not_started" | "contributing" | "reviewing" | "ready" | "failed" | null;
  /** 征稿悬赏（元），not_started 时卡片展示"虚位以待·悬赏¥X" */
  readonly bountyYuan?: number;
}

type Template = BookTemplate | GenreTemplate | AgentTemplate;

/* ── 封面：模板无封面时不再配渐变底色，
   统一落 lib/fallback-cover.ts 的品牌兜底引擎（宣纸书名卡 + 六套画意）── */

/* ── 流派列表（子分类） ── */
const GENRES = [
  { key: "all", label: "全部" },
  { key: "xuanhuan", label: "玄幻" },
  { key: "dushi", label: "都市" },
  { key: "kehuan", label: "科幻" },
  { key: "yanqing", label: "言情" },
  { key: "xuanyi", label: "悬疑" },
  { key: "lishi", label: "历史" },
  { key: "xiuxian", label: "仙侠" },
  { key: "wangyou", label: "网游" },
  { key: "yanjing", label: "惊悚" },
] as const;

/* ── 流派栏无硬编码清单：完全由真实流派库（/api/v1/genres）驱动，
      接口没回来就显示空态，宁可空也不摆假数据 ── */

/* ── 智能体原型数据：完全由 /api/v1/agent-prototypes 驱动（asset 表 type='agent'），
      接口没回来就显示空态，不再硬编码 ── */

/* ── 将天王目录数据转为书籍模板 ── */
export function catalogToBookTemplates(catalog: TianwangCatalog): ReadonlyArray<BookTemplate> {
  const templates: BookTemplate[] = [];

  for (const author of catalog.authors) {
    for (const book of author.books) {
      const genre = book.tags?.[0] || "其他";
      const sourceId = book.sourceId ?? book.sourceSlug;
      templates.push({
        id: `book-${JSON.stringify([book.slug, book.assetId ?? null, book.graphId ?? null])}`,
        kind: "book",
        title: book.title,
        author: author.name,
        genre,
        tags: book.tags || [],
        description: book.shortDescription || "",
        ready: book.deconstructionStatus === "ready",
        status: book.deconstructionStatus,
        slug: book.slug,
        assetId: book.assetId ?? null,
        coverUrl: book.coverUrl ?? null,
        ...(sourceId ? { sourceId } : {}),
        ...(book.sourceSlug && catalog.cloudOrigin ? { cloudOrigin: catalog.cloudOrigin } : {}),
        graphId: book.graphId,
        canUse: book.canUse,
        visibility: book.visibility,
        unlockPriceYuan: book.priceYuan,
        unlocked: book.unlocked,
        bountyYuan: book.bountyYuan,
      });
    }
  }

  return templates;
}

export function CreateHomePage() {
  const shell = useUiShell();
  useEffect(() => {
    let active = true;
    if (shell === "desktop") void import("../styles/create-workspace.css").then(() => { if (active) window.dispatchEvent(new Event("resize")); });
    return () => { active = false; };
  }, [shell]);
  const [oauthDraft] = useState(() => readOAuthDraft<{
    input: string; files: ReadonlyArray<PendingFile>; summoned: Summoned;
    selectedTemplate: Template | null; deconstructTarget: BookTemplate | null;
    mode: CreationMode | "short"; strategy: CreationStrategy; sourceCardId: string | null; search: string;
  }>("create"));
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  useEffect(() => {
    if (!location.search && oauthDraft?.search) setSearchParams(oauthDraft.search, { replace: true });
  }, []);
  const genreParam = searchParams.get("genre");
  const tianmoTab = searchParams.get("tianmo");
  const templateParam = searchParams.get("template");
  const rewardParam = searchParams.get("reward");
  /** 从智能体页「召唤流派/作品专家团/成员」带过来的引用编队与流派。 */
  const routeState = (location.state ?? null) as
    | { summonedCaps?: ReadonlyArray<CapabilityRef & { label?: string }>; summonedSkillIds?: ReadonlyArray<string>; genre?: string; scanSeed?: string; distillMode?: boolean }
    | null;
  const [mainTab, setMainTab] = useState<MainTab>(routeState?.genre ? "genre" : createResourceFromQuery(searchParams));
  // 资源 tab 轨道与上方功能轨道同款：内容放不下时鼠标按住拖动横滑（2026-10-09）。
  const tabsTrack = useDragToScroll<HTMLDivElement>();
  const [evalVisited, setEvalVisited] = useState(mainTab === "eval");
  useEffect(() => { if (mainTab === "eval") setEvalVisited(true); }, [mainTab]);
  const [scanVisited, setScanVisited] = useState(mainTab === "scan");
  const [hotVisited, setHotVisited] = useState(mainTab === "hot");
  useEffect(() => { if (mainTab === "hot") setHotVisited(true); }, [mainTab]);
  useEffect(() => { if (mainTab === "scan") setScanVisited(true); }, [mainTab]);
  useEffect(() => { setMainTab(createResourceFromQuery(searchParams)); }, [tianmoTab, searchParams]);

  /* 输入框轮播占位优先取天魔脑洞真实书名——脑洞每日出新，占位提示跟着换新。
     独立轻量取数，不走 useBrainstormCards（那边带曝光上报，占位复用会虚增曝光）。 */
  const [brainstormExamples, setBrainstormExamples] = useState<readonly string[]>([]);
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      if (document.hidden) return;
      void fetchBrainstormCardPage(12, { summary: true }).then(({ cards }) => {
        if (cancelled) return;
        const titles = cards.map(card => card.title.trim()).filter(Boolean).slice(0, 5);
        if (titles.length) setBrainstormExamples(titles);
      }).catch(() => { /* 取不到就保持静态示例，不打扰 */ });
    };
    load();
    const timer = window.setInterval(load, 10 * 60_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, []);
  function selectMainTab(tab: MainTab, nextIntent?: "create" | "deconstruct") {
    setMainTab(tab);
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      if (nextIntent === "deconstruct") next.set("intent", "deconstruct");
      else if (nextIntent === "create") next.delete("intent");
      next.set("tianmo", tab);
      return next;
    }, { replace: true });
  }
  const [genreFilter, setGenreFilter] = useState<string>("all");
  /** 选用浏览素材时沿用返回首页的路由；切换资源不卸载输入台。 */
  const isResourceBrowse = searchParams.get("intent") !== "deconstruct" && (tianmoTab === "hot" || tianmoTab === "scan" || tianmoTab === "book" || tianmoTab === "genre" || (tianmoTab === "agent" && Boolean(rewardParam)));
  /** 从浏览板块回到创作首页：清 tianmo/genre/template 参数，保留输入台。 */
  function exitBrowseToComposer() {
    if (!isResourceBrowse) return;
    const next = new URLSearchParams(searchParams);
    ["tianmo", "genre", "template", "reward"].forEach(key => next.delete(key));
    navigate(`${location.pathname}${next.size ? `?${next}` : ""}`, { replace: false });
  }
  /** 流派模板详情弹层（点流派卡 = 看详情，不是直接选中）。 */
  const [openGenreTemplate, setOpenGenreTemplate] = useState<GenreTemplate | null>(null);
  /** 未发布的模板原型只提供正文预览。 */
  const [openAgentPrototype, setOpenAgentPrototype] = useState<Template | null>(null);


  // 同一路由内 query 变化（/create?genre=…）不会触发重挂载，靠 effect 同步 tab。
  useEffect(() => {
    if (genreParam && !isCreateResource(tianmoTab)) setMainTab("genre");
  }, [genreParam]);
  useEffect(() => {
    if (routeState?.genre) setMainTab("genre");
  }, [routeState?.genre]);
  // 扫榜页「用这个开写」带过来的选题种子：沿用跨页种子接续，
  // 带着选题回到创作首页，输入台在创作页接住。
  useEffect(() => {
    if (routeState?.scanSeed) {
      if (homeFrozen || sendLock.current) return;
      setInput(previous => appendCreationSeed(previous, routeState.scanSeed!));
      navigate(`${location.pathname}`, { replace: true, state: null });
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
        textarea?.focus(); textarea?.scrollIntoView({ behavior: "smooth", block: "center" });
      }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeState?.scanSeed]);
  /**
   * 拆书状态筛选。一张书架 + 状态 chip，不再分两个看板：
   * 1 vs 210 的数量差让「已拆书」独立成栏永远近乎空屏，状态信息卡片角标
   * 本来就有，筛选只是浏览辅助。
   */
  const [readyFilter, setReadyFilter] = useState<"all" | "ready" | "todo">("all");
  const [input, setInput] = useState(typeof oauthDraft?.input === "string" ? oauthDraft.input : "");
  /* ── 输入框能力：编队 / 附件 —— 数据由 useComposerData 统一提供 ── */
  const [summoned, setSummoned] = useState<Summoned>(oauthDraft?.summoned && Array.isArray(oauthDraft.summoned.skills) && Array.isArray(oauthDraft.summoned.agents) && Array.isArray(oauthDraft.summoned.caps) ? oauthDraft.summoned : EMPTY_SUMMON);
  const [files, setFiles] = useState<ReadonlyArray<PendingFile>>(Array.isArray(oauthDraft?.files) ? oauthDraft.files : []);
  // The same durable draft owns pending receipts and account-scoped disposal on
  // the home form and in the conversation it opens. Session creation must not
  // change this hook's constructor identity before routing succeeds.
  const { draft: homeDraft, state: homeDraftState } = useGeneralDraft(null);
  const activeHomeDraft = useRef<typeof homeDraft | null>(homeDraft); activeHomeDraft.current = homeDraft;
  const homeFrozen = homeDraftState.phase !== "idle";
  const homePending = homeDraftState.pending;
  // 智能体是**跨书**沉淀的资产：新书还不存在，但旧书的角色/势力可以拿来起头。
  const [mode, setMode] = useState<CreationMode | "short">(
    oauthDraft?.mode === "film" || oauthDraft?.mode === "conversation" || oauthDraft?.mode === "short" ? oauthDraft.mode : "guided");
  /** 全自动开关。不进模式那一排 —— 它是「怎么跑」，不是「跑哪条路」。 */
  /** 创作引擎与模式正交：simulate = 天衍 72 轮仿真 + 图谱（会员）。
   *  默认 coding=通用模式（用户裁决 2026-10-19：通用模式是芯片轨第一位、进场默认；
   *  快速直出/仿真推演只在长篇芯片下有意义，选其他表单时从通用模式切出回落快速直出）。
   *  草稿里的 strategy 全量恢复——默认变成通用模式后，fast 不再等于默认值，丢了会掉回通用。 */
  const [strategy, setStrategy] = useState<CreationStrategy>(
    oauthDraft?.strategy === "fast" || oauthDraft?.strategy === "simulate" || oauthDraft?.strategy === "coding" ? oauthDraft.strategy : "coding");
  const composerData = useComposerData({ preserveExplicitModel: true, lazyAgents: true, skillDomain: mode === "conversation" || mode === "film" ? "interactive_fiction" : strategy === "coding" ? undefined : "novel" });
  const { skills, agents: graphAgents, genres, templates: agentTemplates, llm } = composerData;
  useEffect(() => {
    if (mainTab === "genre" || routeState?.genre) composerData.loadDirectory("genres");
    if (routeState?.summonedSkillIds?.length) composerData.loadDirectory("skills");
  }, [mainTab, routeState?.genre, routeState?.summonedSkillIds, composerData.loadDirectory]);
  const hasPinnedResource = hasTemplateResourceCapability(summoned);

  const appliedSkillRoute = useRef<ReadonlyArray<string> | undefined>(undefined);
  useEffect(() => {
    if (homeFrozen || sendLock.current) return;
    const ids = routeState?.summonedSkillIds;
    if (!ids?.length || appliedSkillRoute.current === ids) return;
    const selected = skills.filter(skill => ids.includes(skill.id));
    if (!selected.length) return;
    appliedSkillRoute.current = ids;
    setSummoned(prev => ({ ...prev, skills: [...prev.skills.filter(skill => !selected.some(next => next.id === skill.id)), ...selected] }));
  }, [routeState?.summonedSkillIds, skills]);

  /*
   * 智能体页「召唤流派专家团」带过来的引用 → 直接进输入框编队条。
   *
   * 落地即生效：流派 chip 已在编队里，用户写一句想法就能发——
   * 不用再去找流派卡点一遍。label 等流派库到了再还原。
   */
  useEffect(() => {
    if (homeFrozen || sendLock.current) return;
    const caps = routeState?.summonedCaps;
    if (!caps?.length) return;
    setSummoned((prev) => {
      const have = new Set(prev.caps.map((c) => `${c.ref.kind}:${c.ref.id}`));
      const add = caps
        .filter((c) => !have.has(`${c.kind}:${c.id}`) && !(c.kind === "book-team" && prev.skills.some(skill => skill.sourceGraphId === c.id)))
        .map((c) => {
          const g = genres.find((x) => x.id === c.id);
          const label = c.label ?? (
            c.kind === "book-team" ? `作品专家团（${c.id}）`
            : c.kind === "book-agent" ? `智能体（${c.id.slice(0, 12)}）`
            : g?.name ?? c.id);
          return { ref: { kind: c.kind, id: c.id }, label };
        });
      return add.length === 0 ? prev : { ...prev, caps: [...prev.caps, ...add] };
    });
  }, [routeState?.summonedCaps, genres]);

  useEffect(() => {
    if (homeFrozen || sendLock.current) return;
    let cancelled = false;
    const draft = homeDraft;
    for (const cap of routeState?.summonedCaps ?? []) {
      if (cap.kind !== "book-team") continue;
      void useTianwangBook(cap.id, true).then(book => {
        if (!cancelled && activeHomeDraft.current === draft && draft.getSnapshot().phase === "idle" && !sendLock.current && book.skillId) setSummoned(prev => prev.caps.some(c => c.ref.kind === "book-team" && c.ref.id === cap.id)
          ? summonBookSource({ ...prev, caps: prev.caps.filter(c => c.ref.kind !== "book-team" || c.ref.id !== cap.id) }, book) : prev);
      }).catch(error => {
        // A team without a published source remains available for ordinary discussion.
        if (!cancelled && !(error instanceof ApiError && error.status === 404)) setUseError({ bookId: cap.id, message: error instanceof Error ? error.message : "母本读取失败，请重试", blocked: false });
      });
    }
    return () => { cancelled = true; };
  }, [routeState?.summonedCaps]);

  const [selectedTemplate, setSelectedTemplate] = useState<Template | null>(oauthDraft?.selectedTemplate ?? null);
  /**
   * 这次要干的是「写书」还是「拆书」。
   *
   * 两条路完全不同：写书走 /workbench 的意图卡引导，拆书走七师流水线。
   * 原先没有这个区分——点「去拆书」只是往输入框塞一句提示词，
   * 然后照样跳 /workbench 进写书引导，用户以为在拆书，实际在建新书。
   */
  const intent = searchParams.get("intent") === "deconstruct" ? "deconstruct" : "create";
  const isDesktopHome = shell === "desktop" && intent === "create" && !tianmoTab && !genreParam && !templateParam && !routeState?.scanSeed && !routeState?.genre;
  const setIntent = (nextIntent: "create" | "deconstruct") => setSearchParams(previous => {
    const next = new URLSearchParams(previous);
    if (nextIntent === "deconstruct") next.set("intent", "deconstruct");
    else next.delete("intent");
    return next;
  }, { replace: true });
  const [deconstructTarget, setDeconstructTarget] = useState<BookTemplate | null>(oauthDraft?.deconstructTarget ?? null);
  const [deconstructError, setDeconstructError] = useState<string | null>(null);
  useEffect(() => {
    if (intent === "deconstruct") { if (!isCreateResource(tianmoTab)) setMainTab("book"); }
    else { if (deconstructTarget) setSelectedTemplate(null); setDeconstructTarget(null); setDeconstructError(null); }
  }, [intent]);
  // 短篇不是书的 creationMode（它没有工作台），只是输入台的一种形式；
  // 本地联合类型承载，不污染 CreationMode 的书语义。
  /** 脑洞书名就绪时优先展示（真实方案、每日换新），否则回落静态示例；数组身份稳定，避免打字机轮播反复重启。 */
  const composerPlaceholderExamples = useMemo(
    () => intent !== "deconstruct" && strategy !== "coding" && mode === "guided"
      ? (brainstormExamples.length ? brainstormExamples : shell === "web" ? WEB_GUIDE_EXAMPLES : GUIDE_EXAMPLES)
      : undefined,
    [intent, strategy, mode, brainstormExamples, shell],
  );
  // 功能升级引导：导航/入口永远展示，点击时若权益不够再弹开通引导。
  const [gate, setGate] = useState<null | "simulate" | "fast" | "deconstruct">(null);
  const GATE_COPY = {
    simulate: {
      title: "天衍（仿真）是会员能力",
      desc: "会员仿真在六师创作流程中增加天衍推演，为大纲、卷纲和正文提供角色互动与剧情素材。",
      note: "普通用户可直接使用快速直出：同样保留意图卡、大纲和正文等步骤，六师持续参与，只有天衍仿真不启用。",
    },
    fast: {
      title: "快速直出是会员功能",
      desc: "快速直出由六师 Agent 完成意图卡、大纲与正文，一句话脑洞直接成书。",
      note: "当前账号未包含该权益，开通会员后可用。",
    },
    deconstruct: {
      title: "拆书是会员功能",
      desc: "拆书把大神结构拆成你的创作资产：章纲、骨架、图谱与智能体卡。",
      note: "当前账号未包含该权益，开通会员后可用。",
    },
  } as const;
  const simulateAllowed = useFeatureAllowed("novel.simulate");
  const membership = useMembership();
  // 后台「C端功能映射」控制的入口：映射收走时入口隐藏（功能开关实时同步）。
  const fastWriteAllowed = useFeatureAllowed("novel.fast");
  const deconstructAllowed = useFeatureAllowed("deconstruct.run");
  // 匿名 fail-open 会把 simulateAllowed 抬成 true（见 use-membership），仿真档必须连登录态一起判，
  // 否则匿名选推演不撞墙、直接进了仿真。登录档（fast/拆书）维持现状，拦登录交给发送时。
  const canSimulate = membership.loggedIn && simulateAllowed;

  /* ── r8.5 形式芯片：意图+模式收成一层。
   * 「拆书」也是一种创作形式，与引导/剧场/影游同层——
   * 拆书没有模式/策略，选中即切到天王模板任务池。
   * 「短篇小说」同层：选中后一句话进通用聊天，意图卡确认后一次性生成。 */
  const formKey: "general" | "guide" | "short" | "theater" | "film" | "decon"
    = intent === "deconstruct" ? "decon"
    : mode === "short" ? "short"
    : mode === "conversation" ? "theater"
    : mode === "film" ? "film"
    : strategy === "coding" ? "general" : "guide";
  const applyForm = (key: "general" | "guide" | "short" | "theater" | "film" | "decon") => {
    if (homeFrozen || sendLock.current) return;
    setSendError(null);
    if (key === "decon") {
      setSelectedTemplate(null);
      setDeconstructTarget(null);
      setDeconstructError(null);
      setSourceCardId(null);
      selectMainTab("book", "deconstruct"); // 拆书任务池在「天王模板」，选拆书直接带到货架
      return;
    }
    if (key === "short" || key === "general") {
      // 短篇/通用模式都不消费模板/母本：清掉，别让「已选模板」横在输入台上误导。
      setSelectedTemplate(null);
      setSourceCardId(null);
    }
    if (intent === "deconstruct") clearIntent();
    // 通用模式=strategy coding；从通用切进具体表单时回落快速直出（挡位只属于长篇）。
    setIntent("create");
    setMode(key === "guide" || key === "general" ? "guided" : key === "short" ? "short" : key === "theater" ? "conversation" : "film");
    if (key === "general") setStrategy("coding");
    else if (strategy === "coding") setStrategy("fast");
    // 模式写进地址（?mode=theater|film），侧栏三个模式菜单据此高亮。
    // 从拆书意图或浏览板块切回创作模式时一并清板块参数——创作模式=创作首页，
    // 跨页召唤在当前输入台恢复原引用。
    setSearchParams(previous => {
      const next = new URLSearchParams(previous);
      if (key === "guide" || key === "general") next.delete("mode"); else next.set("mode", key);
      // 从拆书意图或浏览板块切回创作模式：板块/意图参数一并清——创作模式=创作首页
      ["tianmo", "genre", "template", "intent"].forEach(k => next.delete(k));
      return next;
    }, { replace: true });
  };

  // 侧栏点「剧场演绎 / 互动影游 / 长篇小说」只改地址，这里把地址同步成输入台模式
  const modeParam = searchParams.get("mode");
  const modeSynced = useRef(false);
  useEffect(() => {
    if (homeFrozen) return;
    if (modeParam === "general" || modeParam === "guide") { setMode("guided"); setStrategy(previous => modeParam === "general" ? "coding" : previous === "coding" ? "fast" : previous); }
    else if (modeParam === "theater") setMode("conversation");
    else if (modeParam === "film") setMode("film");
    else if (modeParam === "short") setMode("short");
    else if (modeSynced.current) setMode("guided"); // 首次挂载不覆盖登录前草稿里恢复的模式
    modeSynced.current = true;
  }, [modeParam, homeFrozen]); // eslint-disable-line react-hooks/exhaustive-deps

  // Everyone starts with standard creation; simulation is an explicit choice.
  const [cloudStatus, setCloudStatus] = useState<TianwangCatalog["cloudStatus"]>();
  const [bookTemplates, setBookTemplates] = useState<ReadonlyArray<BookTemplate>>([]);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const catalogRequestRef = useRef(0);
  const [agentPrototypes, setAgentPrototypes] = useState<ReadonlyArray<AgentTemplate>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [prototypeLoading, setPrototypeLoading] = useState(true);
  const [prototypeError, setPrototypeError] = useState<string | null>(null);
  const templateLoading = mainTab === "book" ? loading : mainTab === "agent" ? prototypeLoading : false;
  const templateError = mainTab === "book" ? error : mainTab === "agent" ? prototypeError : null;

  // 调试日志：mode 变化时打印
  useEffect(() => {
    console.log("[CreateHomePage] mode 已更新为:", mode);
  }, [mode]);

  const bookLoaded = useRef(false);
  const prototypesLoaded = useRef(false);
  useEffect(() => {
    if ((mainTab !== "book" && !isDesktopHome) || bookLoaded.current) return;
    bookLoaded.current = true;
    const request = ++catalogRequestRef.current;
    void fetchTianwangCatalog()
      .then(catalog => { if (request === catalogRequestRef.current) { setCloudStatus(catalog.cloudStatus); setBookTemplates(catalogToBookTemplates(catalog)); } })
      .catch(err => { if (request === catalogRequestRef.current) setError(err instanceof Error ? err.message : "加载模板失败"); })
      .finally(() => { if (request === catalogRequestRef.current) setLoading(false); });
  }, [mainTab, isDesktopHome, catalogRevision]);
  useEffect(() => {
    if (mainTab !== "agent" || prototypesLoaded.current) return;
    prototypesLoaded.current = true;
    void fetchAgentPrototypes()
      .then(protos => setAgentPrototypes(protos.map(p => ({
        id: p.id, kind: "agent" as const, name: p.name, role: p.role,
        tags: p.tags, description: p.description, content: p.content ?? "", assetId: p.assetId,
        coverUrl: p.coverUrl ?? null, category: p.category ?? null,
        status: p.status ?? null, bountyYuan: p.bountyYuan ?? 0,
      }))))
      .catch(err => setPrototypeError(err instanceof Error ? err.message : "加载模板失败"))
      .finally(() => setPrototypeLoading(false));
  }, [mainTab]);

  // 当前展示的模板列表
  const currentTemplates: ReadonlyArray<Template> = (() => {
    if (mainTab === "hot" || mainTab === "scan" || mainTab === "eval") return [];
    if (mainTab === "book") {
      return bookTemplates.filter((t) =>
        // 「拆书中」归进待拆筛选——它还不能用，但必须看得见（含进度状态）。
        (readyFilter === "all" ? true : readyFilter === "ready" ? t.ready && t.canUse !== false : !t.ready)
        && (genreFilter === "all" || t.genre === GENRES.find((g) => g.key === genreFilter)?.label));
    }
    if (mainTab === "genre") {
      /*
       * 流派栏只认真实流派库（46 个官方流派 + 项目自定义，/api/v1/genres），
       * 与智能体页的流派专家团同源——从那里「召唤」带过来的 ?genre= 名字
       * 才能命中高亮。接口没回来就空着，不摆假数据。
       */
      return genres.map((g) => ({
        id: g.id, kind: "genre" as const, name: g.name,
        status: g.status, bountyYuan: g.bountyYuan, bountyAssetId: g.bountyAssetId, resourceVersion: g.resourceVersion,
        tags: [g.name],
        description: g.status === "not_started" ? g.summary ?? "等待征稿，定稿公开后可用于创作。" : g.bookCount !== undefined
          ? (g.bookCount === 0 && !(g.agentCount ?? 0)
            ? `该流派虚位以待——选中即挂钩流派谱系，你的书会是这里的第一本。`
            : `名下 ${g.bookCount} 本书 · ${g.agentCount ?? 0} 个设定智能体。选中即挂载该流派的写法规范。`)
          : `选中即挂载「${g.name}」的写法规范（核心循环 / 章节配方 / 禁忌反模式）。`,
        assetId: g.assetId ?? null,
        coverUrl: g.coverUrl ?? null,
      }));
    }
    return agentPrototypes;
  })();
  const rewardTemplate = rewardParam && currentTemplates.find(template =>
    template.kind === tianmoTab && template.kind !== "book" && (template.kind === "genre" ? template.bountyAssetId ?? template.assetId : template.assetId) === rewardParam);
  const openedReward = useRef<string | null>(null);
  useEffect(() => {
    if (!rewardParam) { openedReward.current = null; return; }
    if (!rewardTemplate || openedReward.current === rewardParam) return;
    openedReward.current = rewardParam;
    if (rewardTemplate.kind === "genre") setOpenGenreTemplate(rewardTemplate);
    if (rewardTemplate.kind === "agent") setOpenAgentPrototype(rewardTemplate);
  }, [rewardParam, rewardTemplate]);

  /**
   * 发起拆书。
   *
   * 后端拆书走 Agent 工具 `tianwang_deconstruct_source`：Agent 会先问作者名/授权，
   * 齐了再执行。所以这里不直接调接口，而是把请求写进输入框交给对话——用户还能
   * 在同一轮里补充「按 XX 的路数拆」这类要求。
   */
  /**
   * 使用一本已拆的书 —— 真挂上，不是嘴上说说。
   *
   * 后端返回三样：skillId（挂进本轮，Agent 才有查询母本的四个工具）、
   * graphId、以及这本书的专家团。此前这里只往输入框塞一句「参考《X》的风格」，
   * 后端什么都没收到，用户以为在二创，其实模型对这本书一无所知。
   */
  const [useBusy, setUseBusy] = useState<string | null>(null);
  const [useError, setUseError] = useState<{ bookId: string; message: string; blocked: boolean } | null>(null);
  const [pendingUnlock, setPendingUnlock] = useState<{ template: BookTemplate; action: Exclude<TemplateBookAction, "assets">; info: BookUnlockInfo } | null>(null);
  const useBook = async (t: BookTemplate, action: Exclude<TemplateBookAction, "assets">) => {
    if (homeFrozen || sendLock.current) return;
    if (!readAuth()) { startOAuthLogin(window.location.href); return; }
    const draft = homeDraft;
    if (!t.ready || t.canUse === false || (useError?.bookId === t.id && useError.blocked)) return;
    if (t.visibility === "public" && (t.unlockPriceYuan ?? 0) > 0 && !t.unlocked && t.assetId) {
      setPendingUnlock({ template: t, action, info: { assetId: t.assetId, slug: t.slug, graphId: t.graphId ?? t.slug,
        title: t.title, author: t.author, words: null, entities: null, eligible: t.ready,
        reason: t.ready ? "ok" : "creation-early", priceYuan: t.unlockPriceYuan ?? 0, tierLabel: "" } });
      return;
    }
    setUseBusy(t.id);
    setUseError(null);
    try {
      const { path, state } = await prepareTemplateBookCreation(t, action, { input, files, summoned, skills, strategy });
      if (activeHomeDraft.current !== draft || draft.getSnapshot().phase !== "idle" || sendLock.current) return;
      navigate(uiShellHref(path, searchParams.toString()), { state });
      setAssetGateBook(null);
    } catch (error) {
      if (activeHomeDraft.current !== draft) return;
      const unlock = unlockInfoFromError(error);
      if (unlock) { setPendingUnlock({ template: t, action, info: unlock }); return; }
      setUseError({ bookId: t.id, message: error instanceof Error ? error.message : "模板暂时无法使用，请重试。",
        blocked: error instanceof ApiError && [403, 404].includes(error.status) });
    } finally {
      if (activeHomeDraft.current === draft) setUseBusy(null);
    }
  };

  const startDeconstruct = (t: BookTemplate) => {
    if (homeFrozen || sendLock.current) return;
    if (t.bountyYuan && t.assetId) {
      if (!readAuth()) { startOAuthLogin(window.location.href); return; }
      setRewardBook(t); return;
    }
    setSendError(null);
    setIntent("deconstruct");
    setDeconstructTarget(t);
    setSelectedTemplate(t);
    setDeconstructError(null);
    setSourceCardId(null);
    // 输入框在拆书意图下不是必填——拆什么已经由选中的书决定了。
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const [rewardBook, setRewardBook] = useState<BookTemplate | null>(null);
  const prepareBook = (book: BookTemplate) => {
    if (homeFrozen || sendLock.current) return;
    const state = bookTemplateState(book);
    if (state.progress || state.failed) {
      navigate(uiShellHref(`/deconstruction/${encodeURIComponent(book.slug)}`, searchParams.toString()));
      return;
    }
    if (deconstructAllowed) startDeconstruct(book);
    else setGate("deconstruct");
  };

  /** 退回写书意图（用户清掉选中的书时）。 */
  const clearIntent = () => {
    if (homeFrozen || sendLock.current) return;
    setSendError(null);
    setIntent("create");
    setDeconstructTarget(null);
    setDeconstructError(null);
    setSelectedTemplate(null);
  };

  const readyCount = bookTemplates.filter((t) => t.ready && t.canUse !== false).length;
  const todoCount = bookTemplates.filter((t) => !t.ready).length;

  // 已拆模板统一选择用途；桌面资料预览保留，选用后进入同一列表。
  const [assetGateBook, setAssetGateBook] = useState<BookTemplate | null>(null);
  const [assetGateChoosing, setAssetGateChoosing] = useState(false);
  const [assetGateSection, setAssetGateSection] = useState<TemplateSection>("overview");
  const [assetGatePreview, setAssetGatePreview] = useState<BookGraphPreview | null>(null);
  useEffect(() => {
    const change = () => {
      catalogRequestRef.current += 1;
      bookLoaded.current = false;
      setBookTemplates([]); setLoading(true); setError(null);
      setAssetGateBook(null); setAssetGatePreview(null);
      setCatalogRevision(value => value + 1);
    };
    window.addEventListener(AUTH_CHANGED_EVENT, change);
    return () => { window.removeEventListener(AUTH_CHANGED_EVENT, change); };
  }, []);
  const [templateMatches, setTemplateMatches] = useState<DeconstructionTemplateMatch[] | null>(null);
  const [matchedTemplateDetail, setMatchedTemplateDetail] = useState<DeconstructionTemplateMatch | null>(null);
  useEffect(() => {
    if (tianmoTab !== "book" || !templateParam) return;
    setReadyFilter("all"); setGenreFilter("all");
    const template = bookTemplates.find(book => book.slug === templateParam);
    if (template) { setAssetGateBook(template); setMatchedTemplateDetail(null); }
  }, [templateParam, tianmoTab, bookTemplates]);
  const viewMatchedTemplate = (template: DeconstructionTemplateMatch) => {
    setTemplateMatches(null); setMainTab("book"); setMatchedTemplateDetail(template);
    setSearchParams(previous => {
      const next = new URLSearchParams(previous);
      next.set("tianmo", "book"); next.set("template", template.slug); next.delete("genre");
      return next;
    });
  };
  const openAssetDetail = (t: BookTemplate, section: TemplateSection = "overview", preview: BookGraphPreview | null = null) => { setAssetGateChoosing(false); setAssetGateSection(section); setAssetGatePreview(preview); setAssetGateBook(t); };
  const chooseBookAction = (book: BookTemplate) => { if (!homeFrozen && !sendLock.current) { setAssetGateChoosing(true); setAssetGateBook(book); } };
  const showingBookActions = !!assetGateBook?.ready && (shell === "web" || assetGateChoosing);
  useEffect(() => {
    if ((!gate && !assetGateBook) || showingBookActions) return;
    const previous = document.activeElement as HTMLElement | null;
    const controls = () => [...document.querySelectorAll<HTMLElement>(".ch-gate button:not(:disabled), .ch-gate a[href], .ch-gate summary, .ch-gate input[type=radio]:checked:not(:disabled)")];
    controls()[0]?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setGate(null); setAssetGateBook(null); }
      if (event.key !== "Tab") return;
      const items = controls(), first = items[0], last = items.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => { document.body.style.overflow = overflow; document.removeEventListener("keydown", onKey); previous?.focus({ preventScroll: true }); };
  }, [gate, assetGateBook, showingBookActions]);

  // 选择模板
  const prepareTemplateBounty = (template: GenreTemplate | AgentTemplate) => {
    if (homeFrozen || sendLock.current) return;
    const genre = template.kind === "genre";
    const taskId = genre ? template.bountyAssetId ?? template.assetId : template.assetId;
    const content = genre ? "起草适用题材、阅读体验、核心推进机制、规则及边界、章节配方、禁忌和样例。"
      : "起草角色定位、性格、说话方式、适用范围及示例。";
    const task = template.bountyYuan && taskId ? `发布时保留征稿任务编号 ${taskId}。` : "";
    setStrategy("coding");
    setSelectedTemplate(null);
    pickBrainstorm(`参与「${template.name}」${genre ? "流派" : "分身"}征稿。${content}先和我确认定稿，再以任务原名入库公开。${task}`);
  };
  const handleSelectTemplate = (template: Template) => {
    if (homeFrozen || sendLock.current) return;
    if (template.kind === "genre" && template.status === "not_started") {
      prepareTemplateBounty(template);
      return;
    }
    if (template.kind === "agent") {
      setSendError("此旧模板尚未发布为固定版本，请在模板库中入库后选用。");
      return;
    }
    clearIntent();
    exitBrowseToComposer();
    setSourceCardId(null);
    setSelectedTemplate(template);
    let prefix = "";
    if (template.kind === "book") {
      prefix = `参考《${template.title}》的风格`;
    } else if (template.kind === "genre") {
      if (template.assetId && template.resourceVersion) setSummoned(previous => addTemplateResourceCapability(previous,
        templateResourceCapability(template.assetId!, template.resourceVersion!), template.name));
      prefix = `使用「${template.name}」流派设定`;
    }
    setInput(previous => appendCreationSeed(previous, prefix + "，"));
  };

  // 发送
  // ── 天魔脑洞卡：卡流展示已迁到「天魔脑洞」板块顶部图文轨道（HotboardPanel）。
  // 这里只保留来源卡 id——点轨道卡填进来的种子要透传 book_source_topic（书↔热点溯源）。
  const [sourceCardId, setSourceCardId] = useState<string | null>(typeof oauthDraft?.sourceCardId === "string" ? oauthDraft.sourceCardId : null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  useOAuthDraft("create", { input, files, summoned, selectedTemplate, deconstructTarget, mode, strategy, sourceCardId, search: searchParams.toString() }, setSendError);
  const sendLock = useRef(false);
  const composerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    activeHomeDraft.current = homeDraft;
    sendLock.current = false; setSending(false); setSendError(null); setUseBusy(null);
    return () => { if (activeHomeDraft.current === homeDraft) activeHomeDraft.current = null; };
  }, [homeDraft]);
  const submitHomeTurn = (operation: () => Promise<{sessionId: string} | null>, failure?: (error: unknown) => string) => {
    const draft = homeDraft;
    sendLock.current = true; setSending(true); setSendError(null);
    void operation().then(result => {
      // 拆书任务按真实目的地进拆书会话页，其余创作仍进通用会话页（2026-10-19 保留目的地）。
      if (result && activeHomeDraft.current === draft) navigate(`${intent === "deconstruct" ? "/deconstruction/session" : "/agent"}/${encodeURIComponent(result.sessionId)}`);
    }).catch(error => {
      if (activeHomeDraft.current === draft) setSendError(failure?.(error) ?? (error instanceof Error ? error.message : "发送失败，输入已保留"));
    }).finally(() => {
      if (activeHomeDraft.current === draft) { sendLock.current = false; setSending(false); }
    });
  };
  const retryHomeTurn = () => {
    if (sendLock.current || useBusy || !homePending) return;
    submitHomeTurn(() => homeDraft.send(homePending));
  };

  /** 真正起拆书（复用弹窗里选「仍要自己拆」也走这里）。 */
  const runDeconstruct = (target: { slug: string; id: string }) => {
    sendLock.current = true;
    setUseBusy(target.id);
    setDeconstructError(null);
    void startSourceDeconstruction({ sourceId: target.slug })
      .then((started) => {
        navigate(`/deconstruction/${encodeURIComponent(started.slug)}`);
      })
      .catch((e: unknown) => {
        // 常见的是「已在拆书中」——这不是错误，直接把用户送到进度页看着。
        const message = (e as Error).message;
        if (/已在拆书|正在拆|busy/iu.test(message)) {
          navigate(`/deconstruction/${encodeURIComponent(target.slug)}`);
          return;
        }
        setDeconstructError(message);
      })
      .finally(() => { sendLock.current = false; setUseBusy(null); });
  };

  /* ── 拆解师复用市场：同一本书已有拆解，先问「复用还是自己拆」 ── */
  const [reuseOffers, setReuseOffers] = useState<{ slug: string; offers: DeconReuseOffer[]; thenUse?: boolean } | null>(null);
  const [reuseBusyAsset, setReuseBusyAsset] = useState<string | null>(null);
  const [reuseError, setReuseError] = useState<string | null>(null);
  const handleReuse = async (offer: DeconReuseOffer) => {
    if (!readAuth()) { startOAuthLogin(window.location.href); return; }
    setReuseBusyAsset(offer.assetId);
    setReuseError(null);
    const context = reuseOffers;
    try {
      await purchaseDeconReuse(offer.assetId, offer.quote.price);
      setReuseOffers(null);
      if (context?.thenUse) {
        const template = bookTemplates.find((item) => item.slug === context.slug);
        if (template) chooseBookAction({ ...template, unlocked: true });
        else navigate(`/deconstruction/${encodeURIComponent(offer.slug)}`);
      } else {
        navigate(`/deconstruction/${encodeURIComponent(offer.slug)}`);
      }
    } catch (e) {
      setReuseError(e instanceof Error ? e.message : "复用失败，请重试。");
    } finally {
      setReuseBusyAsset(null);
    }
  };

  const handleSend = (independentAttempt = false) => {
    if (sendLock.current || useBusy) return;
    if (homePending) { retryHomeTurn(); return; }
    if (homeFrozen) return;
    if (selectedTemplate?.kind === "agent") {
      setSendError("此旧模板尚未发布为固定版本，请移除后从模板库选用。");
      return;
    }
    /*
     * 产品流程的登录拦截点：创作首页人人可看，点「开始创作/开始拆书」这类
     * 真正创作动作时，未登录就**直接跳中转站授权页**（一次跳转，登录授权后
     * 回到本页重试）。不做任何中间承接页。
     */
    if (!readAuth()) {
      startOAuthLogin(window.location.href);
      return;
    }
    /* ── 拆书：走七师流水线，不进写书引导 ── */
    if (intent === "deconstruct" && deconstructTarget) {
      if (!deconstructAllowed) { setGate("deconstruct"); return; }
      const target = deconstructTarget;
      sendLock.current = true;
      setUseBusy(target.id);
      setDeconstructError(null);
      // 复用市场先行：库里已有同书拆解就先弹「复用/自己拆」，绝不静默代拆。
      void fetchDeconReuseOffers(target.slug)
        .then((result) => {
          if (result.enabled && result.offers.length > 0) {
            setReuseOffers({ slug: target.slug, offers: [...result.offers] });
            return true;
          }
          return false;
        })
        .catch(() => false)
        .then((asked) => {
          if (asked) { sendLock.current = false; setUseBusy(null); return; }
          runDeconstruct(target);
        });
      return;
    }

    if (intent === "deconstruct" && !input.trim() && !files.length) {
      setDeconstructError("请用「附件」上传小说，或在下方选择待拆书。");
      composerRef.current?.querySelector<HTMLButtonElement>('[aria-label="添加文件或图片"]')?.focus();
      return;
    }
    /* ── 短篇：明示指令进通用聊天，智能体出短篇意图卡，确认后后台一次生成。
        拆书意图（上传了书或选了待拆书）优先于模式芯片，不落进短篇分支。 ── */
    if (mode === "short" && intent !== "deconstruct") {
      if (hasPinnedResource && strategy !== "coding") {
        setSendError("短篇小说暂不支持这类模板，请选择长篇小说或剧场演绎。");
        return;
      }
      if (!input.trim() && !files.length) return;
      submitHomeTurn(async () => {
        const text = strategy === "coding" ? input : `请以短篇小说模式创作：${input}`;
        return sendHomeAgent(homeDraft, { text, files, summoned, model: readModelChoice() }, "short", strategy);
      });
      return;
    }

    if (intent !== "deconstruct" && mode === "film" && strategy !== "coding" && hasPinnedResource) {
      setSendError("这类模板暂不支持互动影游，请选择长篇小说或剧场演绎。");
      return;
    }
    if (!input.trim() && !files.length) return;
    // Free input is understood by the agent before any creation page is opened.
    // Selecting a creation template remains an explicit existing creation entry.
    if (strategy === "coding" || intent === "deconstruct" || (!selectedTemplate && !sourceCardId && !hasPinnedResource && !hasNovelSource(summoned))) {
      if (intent === "deconstruct" && !deconstructAllowed) { setGate("deconstruct"); return; }
      const checkingTemplates = intent === "deconstruct" && files.length > 0 && !independentAttempt;
      submitHomeTurn(async () => {
        if (checkingTemplates) {
          const matches = await matchDeconstructionTemplates(files);
          if (matches.length) { if (activeHomeDraft.current === homeDraft) setTemplateMatches(matches); return null; }
        }
        // 上传件沿已有会话附件通道交给拆书工具，不要求重新上传或选书。
        const text = intent === "deconstruct" ? `请对${files.length ? "本次上传的书籍" : "以下材料"}进行拆书。${independentAttempt ? "仍要独立拆书，使用newAttempt=true，保留已有成果。" : ""}${input.trim() ? `\n\n${input}` : ""}` : input;
        if (activeHomeDraft.current !== homeDraft) return null;
        return sendHomeAgent(homeDraft, { text, files, summoned, model: readModelChoice() }, mode, strategy);
      }, error => error instanceof Error ? error.message : "发送失败，输入已保留");
      return;
    }
    // 对话模式下书还不存在，不能伪造 bookId（后端会 BOOK_NOT_FOUND）：
    // 开一个 book-create 会话，让 Agent 在对话过程中建书。
    // 注意：绝不要伪造 bookId 进工作台——后端 404，页面所有按钮都是死的。
    // 三种模式统一走「先建书」：各自的页面会先出意图卡，确认后才拿到真 id。
    // 编队与附件随 state 带进下游页面：在首页选的技能、召唤的专家、扔进来的
    // 小说母本，进对话/工作台后要接着生效，不能在跳转时丢掉。
    // 选中的流派模板同样要进编队（capabilityRefs 通道）——否则「召唤流派专家团
    // 起新书」到了对话里只剩一句文本，Agent 不知道当前流派是哪个。
    const genreCap = selectedTemplate?.kind === "genre" && !selectedTemplate.resourceVersion
      ? [{ kind: "genre" as const, id: selectedTemplate.id }]
      : [];
    const state = {
      instruction: input, templateId: selectedTemplate?.id, mode, strategy,
      brainstormCardId: sourceCardId ?? undefined,
      approvalPolicy: MODE_TO_BACKEND[mode === "short" ? "guided" : mode].approvalPolicy,
      summonedSkillIds: summoned.skills.map((s) => s.id),
      summonedAgentNames: summoned.agents.map((a) => a.name),
      summonedCaps: [
        ...summoned.caps.map((c) => ({ ...c.ref, label: c.label })),
        ...genreCap
          .filter((g) => !summoned.caps.some((c) => c.ref.kind === "genre" && c.ref.id === g.id))
          .map(ref => ({ ...ref, label: selectedTemplate?.kind === "genre" ? selectedTemplate.name : ref.id })),
      ],
      attachments: files.map((f) => ({
        id: f.id, filename: f.filename, mediaType: f.mediaType, dataUrl: f.dataUrl,
      })),
      initialInput: {
        text: input, files, model: readModelChoice(),
        brainstormCardId: sourceCardId ?? undefined,
        summoned: {
          ...summoned,
          caps: [...summoned.caps, ...genreCap.filter((g) => !summoned.caps.some((c) => c.ref.kind === "genre" && c.ref.id === g.id))
            .map(ref => ({ ref, label: selectedTemplate?.kind === "genre" ? selectedTemplate.name : ref.id }))],
        },
      },
    };
    /*
     * 从首页出发一律进工作台。
     *
     * 原来「开了全自动就直接去 /auto（观看推演）」——那个分支跟着首页的开关
     * 一起去掉了：现在全自动是工作台里的开关，人本来就在工作台，不需要另开
     * 一个页面。想纯观看的话工作台打开开关即可，闸门自己会过。
     */
    navigate(
      mode === "conversation" ? "/conversation"
        : mode === "film" ? "/film"
        : "/workbench",
      { state },
    );
  };

  const pickBrainstorm = (seed: string, cardId?: string) => {
    if (homeFrozen || sendLock.current) return;
    clearIntent();
    exitBrowseToComposer();
    setInput(previous => appendCreationSeed(previous, seed));
    setSourceCardId(cardId ?? null);
    requestAnimationFrame(() => requestAnimationFrame(() => { const textarea = composerRef.current?.querySelector<HTMLTextAreaElement>("textarea.cp-input"); textarea?.focus(); textarea?.scrollIntoView({ behavior: "smooth", block: "center" }); }));
  };
  const hero = shell === "web" ? <CreationCapabilityHero initialTopic={intent === "deconstruct" ? 3 : 0} /> : (<div className="ch-hero">
          {!isDesktopHome && <div className="ch-hero-eyebrow">{intent === "deconstruct" ? "读懂一本书，留下自己的创作资产。" : <>创作 · {MAIN_TABS.find(resource => resource.key === mainTab)?.label}</>}</div>}
          <h1 className="ch-hero-title">
            {intent === "deconstruct" ? <>读一本，<span>拆懂一个故事。</span></> : mode === "short" ? <>一个脑洞，<span>一次写成短篇。</span></> : mode === "conversation" ? <>今天，<span>让故事登场。</span></> : mode === "film" ? <>今天，<span>走进你的故事。</span></> : <>今天，<span>写一个好故事。</span></>}
          </h1>
          {shell === "desktop" && !isDesktopHome && <p className="create-hero-note">{intent === "deconstruct" ? "上传小说或选择待拆书，逐步拆解人物、结构与写法。" : mode === "conversation" ? "选一个故事方向，让人物在对话中相遇。" : mode === "film" ? "写下故事与角色，把选择交给进入故事的人。" : "从故事想法开始，逐步确认大纲与章节。"}</p>}
        </div>);

  const resourcePanel = (<>{/* 天魔脑洞卡流已迁至「天魔脑洞」板块顶部图文轨道（HotboardPanel，用户裁决 2026-09-09）。
            聊天框上方不再重复展示。 */}

        {/* ── 输入框区域（所有模式共享，与对话页同一个 Composer） ──
            功能轨道独立于输入卡片，新增入口沿横向轨道延伸。
            芯片即意图+模式：长篇小说/剧场演绎/互动影游 = 创作三种形态，
            拆书入库 = 拆书意图（八师流水线，无模式/策略可言）。
            仿真默认关闭，由用户明确开启；无权限时点击弹开通引导。 */}
        {/* ── 灵感来源：热榜 + 三类模板（三种模式通用，都是往输入框里塞方向） ── */}
        {true && (
          <>

            {mainTab === "agent" && <p className="ch-resource-description">人物画像、设定和创作顾问统一在输入框「＋ → 智能体」选用，名称后显示成长阶段；未发布原型仅供预览。</p>}
            {/* ── 天魔脑洞：批次牌阵（r8.5 定稿） + 热点原料会员层 ── */}
            <div hidden={mainTab !== "hot"}>
              {(hotVisited || mainTab === "hot") && <HotboardPanel
                presentation={shell === "web" ? "deck" : "workspace"}
                active={mainTab === "hot"}
                onPick={pickBrainstorm}
                onScan={() => selectMainTab("scan")}
              />}
            </div>

            {/* ── 天魔扫榜：同级入口，切换后保留已打开的报告 ── */}
            <div hidden={mainTab !== "scan"}>
              {(scanVisited || mainTab === "scan") && <ScanPanel onPick={(seed) => {
                if (homeFrozen || sendLock.current) return;
                clearIntent();
                exitBrowseToComposer();
                setInput(previous => appendCreationSeed(previous, seed));
                setSelectedTemplate(null);
                setSourceCardId(null);
                requestAnimationFrame(() => requestAnimationFrame(() => {
                  const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
                  textarea?.focus();
                  textarea?.scrollIntoView({ behavior: "smooth", block: "center" });
                }));
              }} />}
            </div>

            <div className="ch-evaluation" hidden={mainTab !== "eval"}>
              {(evalVisited || mainTab === "eval") && <ModelEvalPage embedded />}
            </div>

            {mainTab === "book" && cloudStatus === "login_required" && <p role="status" className="empty-desc">授权登录后可查看官方云端公开模板；当前展示本地模板。</p>}
            {mainTab === "book" && cloudStatus === "unavailable" && <p role="alert" className="empty-desc">官方模板库暂时无法连接，当前仅展示本地模板，请稍后刷新重试。</p>}
            {/* ── 天王模板：拆书状态筛选（一张书架 + 状态 chip）。
                展示区永远全量展示、筛选 chips 原样（用户裁决 2026-10-19：首页不放推荐，推荐只属于工作台）── */}
            {mainTab === "book" && (
              <div className="category-bar" style={{ marginBottom: 12 }}>
                <Chip pressed={readyFilter === "all"} count={bookTemplates.length} onClick={() => setReadyFilter("all")}>全部</Chip>
                <Chip pressed={readyFilter === "ready"} count={readyCount} onClick={() => setReadyFilter("ready")}>可二创</Chip>
                <Chip pressed={readyFilter === "todo"} count={todoCount} onClick={() => setReadyFilter("todo")}>待拆</Chip>
              </div>
            )}

            {/* ── 天王模板：流派子筛选 ── */}
            {mainTab === "book" && (
              <div className="category-bar" style={{ marginBottom: 20 }}>
                {GENRES.map((genre) => (
                  <Chip key={genre.key} pressed={genreFilter === genre.key} onClick={() => setGenreFilter(genre.key)}>{genre.label}</Chip>
                ))}
              </div>
            )}

            {/* ── 模板卡片网格 ── */}
            {mainTab === "book" && useError && <p role="alert" style={{ color: "var(--warn)", marginBottom: 16 }}>{useError.message}</p>}
            {mainTab === "hot" || mainTab === "scan" || mainTab === "eval" ? null : templateLoading ? (
              <div style={{ textAlign: "center", padding: "60px 0", color: "var(--faint)" }}>
                <Loader2 size={28} style={{ margin: "0 auto 12px", animation: "spin 1s linear infinite" }} />
                <p>加载模板中…</p>
              </div>
            ) : templateError ? (
              <div style={{ textAlign: "center", padding: "60px 0", color: "var(--warn)" }}>
                <p>{templateError}</p>
                <button
                  onClick={() => window.location.reload()}
                  style={{ marginTop: 12, color: "var(--accent)", fontSize: 13 }}
                >
                  重试
                </button>
              </div>
            ) : (
              <div className="template-grid" data-resource={mainTab}>
                {(mainTab === "genre" || mainTab === "agent") && (
                  <button type="button" className="home-template-card template-add-tile" aria-label="没有想要的？召唤智能体帮你新增"
                    disabled={homeFrozen || sending}
                    onClick={() => { if (homeFrozen || sendLock.current) return; setStrategy("coding"); pickBrainstorm(mainTab === "genre"
                      ? "我想新增一个天王流派：请按现有流派的模板格式（写法规范 / 核心循环 / 章节配方 / 禁忌反模式）帮我起草，定稿后入到流派分类里。"
                      : "我想新增一个天王分身：请按现有分身的模板格式（定位 / 核心欲望与目标 / 核心缺陷与冲突 / 行为选择）帮我起草，定稿后入到对应分类里。"); }}
                    style={{ display: "flex", flexDirection: "column", borderRadius: "var(--radius)", overflow: "hidden",
                      border: "1px solid var(--line)", background: "var(--panel)", boxShadow: "var(--shadow)",
                      transition: "all 0.2s", textAlign: "left", cursor: "pointer", padding: 0 }}>
                    {/* 上半：与其他卡片同款的兜底封面 + 大加号 + 标题叠字 */}
                    <span aria-hidden="true" style={{ aspectRatio: "3/4", width: "100%", flexShrink: 0, position: "relative",
                      display: "flex", alignItems: "flex-end", padding: 12,
                      background: `url("${fallbackCoverArt("召唤智能体新增", { genre: mainTab === "genre" ? "天王流派" : "天王分身" })}") center/cover no-repeat` }}>
                      <span style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
                        <Plus size={96} strokeWidth={1.5} style={{ color: "rgba(255,255,255,.92)", filter: "drop-shadow(0 3px 14px rgba(0,0,0,.45))" }} />
                      </span>
                      <span style={{ position: "absolute", inset: 0, background: "linear-gradient(to top, rgba(0,0,0,0.7) 0%, transparent 50%)" }} />
                      <span style={{ position: "absolute", top: 8, left: 8, padding: "2px 8px", borderRadius: 999,
                        background: "rgba(0,0,0,0.5)", color: "rgb(255 255 255)", fontSize: 12, fontWeight: 600, backdropFilter: "blur(4px)" }}>新增</span>
                      <span style={{ position: "relative", color: "rgb(255 255 255)" }}>
                        <span style={{ display: "block", fontSize: 14, fontWeight: 700 }}>召唤智能体新增</span>
                        <span style={{ display: "block", fontSize: 12, opacity: 0.8 }}>{mainTab === "genre" ? "流派模板" : "分身模板"}</span>
                      </span>
                    </span>
                    {/* 下半：白色信息区，与其他卡片同构 */}
                    <span style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 6, padding: 12 }}>
                      <span style={{ padding: "2px 6px", borderRadius: 999, background: "var(--warn-soft)",
                        color: "var(--warn)", fontSize: 12, fontWeight: 600 }}>
                        {mainTab === "genre" ? "新增流派" : "新增分身"}
                      </span>
                      <span style={{ fontSize: 13, color: "var(--muted)", lineHeight: 1.5 }}>
                        {mainTab === "genre"
                          ? "说出你想要的流派，智能体按现有模板格式起草写法规范，定稿直接入这个分类。"
                          : "说出你想要的角色或设定，智能体按现有模板格式起草，定稿直接入这个分类。"}
                      </span>
                    </span>
                  </button>
                )}
                {currentTemplates.map((template) => (
                  <TemplateCard
                    key={template.id}
                    template={template}
                    isSelected={selectedTemplate?.id === template.id}
                    highlighted={(mainTab === "genre" && template.kind === "genre" && genreParam === template.name) || (mainTab === "book" && template.kind === "book" && templateParam === template.slug)}
                    onSelect={() => {
                      // 已拆完的书：卡片本体 = 查看拆书资产（会员门在 openAssetDetail 里）
                      if (template.kind === "book" && template.ready) { openAssetDetail(template); return; }
                      // 拆书中 / 已失败的书点进流程页——它可能正卡在评审闸门上等人点通过。
                      // 原先这里会落到 handleSelectTemplate，往输入框塞一句「参考《X》的风格」，
                      // 而这本书根本还不能用，等于把用户带偏。
                      if (template.kind === "book"
                        && (template.status === "in_progress" || template.status === "partial"
                          || template.status === "failed")) {
                        prepareBook(template);
                        return;
                      }
                      // 流派卡 = 先看详情（写法/名下书目/精选智能体），
                      // 在详情里点「用这个流派创作」才选中——不再一点就只塞一句文本。
                      if (template.kind === "genre") { setOpenGenreTemplate(template); return; }
                      if (template.kind === "book" && template.bountyYuan) { prepareBook(template); return; }
                      // 原型预览不能冒充已选用的发布版本。
                      if (template.kind === "agent") { setOpenAgentPrototype(template); return; }
                      handleSelectTemplate(template);
                    }}
                    {...(template.kind === "book" && !template.ready
                      && template.status !== "in_progress" && template.status !== "partial"
                      ? { onDeconstruct: () => prepareBook(template) }
                      : {})}
                    {...(template.kind === "book" && template.ready
                      ? { onUse: () => chooseBookAction(template) }
                      : {})}
                    busy={useBusy === template.id}
                    useDisabled={template.kind === "book" && (template.canUse === false || (useError?.bookId === template.id && useError.blocked))}
                  />
                ))}
              </div>
            )}

            {/* 热榜页没有"模板"这个概念，别把模板空状态漏出来 */}
            {mainTab !== "hot" && mainTab !== "scan" && mainTab !== "eval" && !templateLoading && !templateError && currentTemplates.length === 0 && (
              <div style={{ textAlign: "center", padding: "60px 0", color: "var(--faint)" }}>
                <Search size={32} style={{ margin: "0 auto 12px", opacity: 0.4 }} />
                <p>{mainTab === "genre" ? "流派没加载出来？刷新页面即可重试" : "该分类暂无模板"}</p>
              </div>
            )}


          </>
        )}</>);

  const composer = (<section className="create-dock" aria-label="创作输入台">
        {shell === "desktop" && <p className="create-dock-note">也可以直接写下自己的想法</p>}
        {(shell === "web" || isDesktopHome) && <CreateFeatureRail selected={formKey} onChange={applyForm} disabled={homeFrozen || sending || Boolean(useBusy)} showCover={shell !== "web"} />}
        <div className="cw-wrap">
          <LiquidSurface active={shell === "desktop"} className={`cw-card${shell === "desktop" ? " desk-composer" : ""}`} ref={composerRef}>
            <div className="cw-context">{shell === "desktop" && !isDesktopHome && <CreateFeatureRail presentation="select" selected={formKey} onChange={applyForm} disabled={homeFrozen || sending || Boolean(useBusy)} />}<p className={`cw-form-description${shell === "desktop" && formKey === "guide" ? " is-write-guidance" : ""}`}>{formKey === "decon" ? "上传小说或选择待拆书，提炼章纲、人物与写法。"
              : formKey === "general" ? "聊天、创建技能、写代码，也能按你的要求开始小说创作。"
              : strategy === "coding" ? "日常聊天、创建技能或处理工作区任务。"
              : formKey === "theater" ? "与角色和专家团讨论剧情，推进故事。"
              : formKey === "film" ? "设定世界与选择，创作可互动的故事。"
              : shell === "web" ? "从故事想法开始，逐步确认大纲与章节。" : "写下你的故事想法"}</p>
            {/* 挡位只属于长篇小说（用户裁决 2026-10-19）：通用模式/短篇/剧场/影游/拆书都不显示引擎挡位。 */}
            {formKey === "guide" && <SimulationEnginePicker
              disabled={homeFrozen || sending || Boolean(useBusy)}
              desktop={shell === "desktop"}
              strategy={homePending?.creationStrategy ?? strategy}
              canSimulate={canSimulate}
              onPick={(next) => {
                if (homeFrozen || sendLock.current) return;
                if (next === "simulate") { canSimulate ? setStrategy("simulate") : setGate("simulate"); }
                else { fastWriteAllowed ? setStrategy("fast") : setGate("fast"); }
              }}
            />}
            </div>
          <Composer
            presentation="home"
            initialDistill={routeState?.distillMode === true}
            homeToolStyle={shell === "web" ? "compact" : "expanded"}
            showSourceHint={intent !== "deconstruct"}
            placeholderExamples={composerPlaceholderExamples}
            value={homePending ? homeDraftState.text : input}
            onChange={(value) => { if (homeFrozen || sendLock.current) return; setInput(value); setSendError(null); setDeconstructError(null); }}
            onSend={() => handleSend()}
            disabled={sending || Boolean(useBusy)}
            readOnly={homeFrozen}
            placeholder={
              intent === "deconstruct"
                ? "补充拆书要求（可选），留空即可直接拆书。"
                : strategy === "coding"
                ? "聊点什么，或描述你想创建的技能与任务…"
                : mode === "short"
                ? "用一句话讲清这篇短篇：主角被什么压住、靠什么翻盘…"
                : mode === "conversation"
                ? "描述你想写的故事，规划师会帮你梳理方向…（/ 唤技能，@ 召唤专家）"
                : mode === "film"
                ? "描述这部影游的前提：什么世界、主角面临什么选择…"
                : "写下故事想法，或用 / 选技能、@ 找专家团…"
            }
            // 首页要写一整段描述，Enter 换行，⌘/Ctrl+Enter 才发。
            submitOn="mod-enter"
            sendLabel={homeDraftState.phase === "uncertain" ? "重试确认" : intent === "deconstruct"
              ? useBusy || sending ? "正在提交…" : deconstructTarget || files.length || input.trim() ? "开始拆书" : "上传或选择待拆书"
              : formKey === "general" ? "发送"
              : sending ? "正在发送…" : strategy === "coding" ? "发送" : mode === "short" ? "生成短篇"
              : !selectedTemplate && !hasPinnedResource && !hasNovelSource(summoned) ? "开始创作"
              : mode === "conversation" ? "进剧场"
                : mode === "film" ? "做影游"
                : "开始创作"}
            {...(intent === "deconstruct" || homePending ? { allowEmpty: true } : {})}
            banner={homePending ? <div role="status" className="create-source-binding"><span>{homeDraftState.phase === "uncertain" ? "发送结果尚未确认；重试将核对原请求，保留原模型、选择与附件。" : "正在提交原请求…"}{homeDraftState.files.length > 0 && ` 材料：${homeDraftState.files.map(file => file.filename).join("、")}`}</span></div> : selectedTemplate
              ? <SelectedTemplateBanner
                  template={selectedTemplate}
                  intent={intent}
                  {...(deconstructError ? { error: deconstructError } : {})}
                  onClear={clearIntent}
                />
              : sourceCardId ? <div className="create-source-binding"><BookOpen size={15} /><span>已关联脑洞素材</span><button type="button" aria-label="取消脑洞来源关联" onClick={() => setSourceCardId(null)}><X size={14} /></button></div> : undefined}
            summoned={homePending ? homeDraftState.selectionPresentation ?? summoned : summoned}
            onSummonedChange={value => { if (!homeFrozen && !sendLock.current) setSummoned(value); }}
            skills={skills}
            agents={graphAgents}
            remoteAgents
            genres={genres}
            templates={agentTemplates}
            files={files}
            onFilesChange={(value) => { if (homeFrozen || sendLock.current) return; setFiles(value); setDeconstructError(null); }}
            models={composerData.models}
            selected={homePending?.model ? {service:homePending.model.service,serviceLabel:homePending.model.service,id:homePending.model.model,name:homePending.model.model} : composerData.selected}
            onModelChange={value => { if (!homeFrozen && !sendLock.current) composerData.selectModel(value); }}
            imageModels={composerData.imageModels}
            selectedImage={composerData.selectedImage}
            onImageModelChange={value => { if (!homeFrozen && !sendLock.current) composerData.selectImageModel(value); }}
            model={llm?.model}
            modelNotice={composerData.modelNotice}
            modelsLoading={composerData.modelsLoading}
            onLoadModels={composerData.loadModels} onLoadDirectory={composerData.loadDirectory}
            onManageModels={() => {
              if (!readAuth()) { startOAuthLogin(window.location.href); return; }
              navigate("/settings");
            }}
          />
          {!selectedTemplate && deconstructError && <p className="cw-material-error" role="alert">{deconstructError}</p>}
          {(sendError || homeDraftState.error) && <ModelErrorNotice error={sendError || homeDraftState.error!} />}
          {homeDraftState.storageWarning && <p role="status">浏览器未能保存草稿，请保留此页直到发送结果确认。</p>}
          </LiquidSurface>
        </div>
        {shell === "web" && <div className="create-assist-row">
          <div className="create-assist-tools"><RecentAgentSessionsTrigger /><Link className="create-cover-link" to="/covers"><Image size={18} aria-hidden="true" />天工封面</Link></div>
          <ProductEntryRail products={[{ name: "中转站 GaoTK", shortName: "GaoTK", href: membership.sub2apiUrl || "https://gaotk.com", logo: "/brand/gaotk.svg" }]} />
        </div>}
        </section>);

  return (
    <div className={`ch-home create-home--${shell}${isDesktopHome ? " create-home--desk" : ""}${shell === "desktop" && (mainTab === "hot" || mainTab === "scan") ? " create-home--tianmo" : ""}`} style={{ minHeight: "100vh", display: "flex", flexDirection: "column" }}>
      <BlockWallBackground />
      {pendingUnlock && <BookUnlockDialog key={pendingUnlock.info.assetId} info={pendingUnlock.info} onClose={() => setPendingUnlock(null)} onUnlocked={() => {
          const { template, action } = pendingUnlock;
          setPendingUnlock(null);
          void useBook({ ...template, unlocked: true }, action);
      }} />}
      {templateMatches && <DeconstructionTemplateMatchDialog templates={templateMatches} onView={viewMatchedTemplate} onCancel={() => setTemplateMatches(null)} onIndependent={() => { setTemplateMatches(null); handleSend(true); }} />}
      {reuseOffers && <DeconstructionTemplateMatchDialog templates={[]} offers={reuseOffers.offers}
        onReuse={handleReuse} reuseBusyAsset={reuseBusyAsset} reuseError={reuseError}
        onCancel={() => setReuseOffers(null)}
        onIndependent={() => {
          const slug = reuseOffers.slug;
          setReuseOffers(null);
          const template = bookTemplates.find((item) => item.slug === slug);
          runDeconstruct(template ?? { slug, id: `book:${slug}` });
        }} />}
      {matchedTemplateDetail && !assetGateBook && <DeconstructionTemplateMatchDialog detail templates={[matchedTemplateDetail]} onView={template => { setMatchedTemplateDetail(null); navigate(`/deconstruction/${encodeURIComponent(template.slug)}`); }} onCancel={() => setMatchedTemplateDetail(null)} onIndependent={() => { setMatchedTemplateDetail(null); handleSend(true); }} />}
      {/* r8.5：模式/策略不再是页顶平铺的两排——它们收进输入框上方的
          形式芯片条 + 仿真状态珠（见下方 cw-bar），一次交互即可完成。 */}

      {gate && (<OverlayPortal enabled={shell === "desktop"}>
        <div className="ch-gate" role="dialog" aria-modal="true" aria-label={GATE_COPY[gate].title} onClick={() => setGate(null)}>
          <div className="ch-gate-box" onClick={(e) => e.stopPropagation()}>
            <button className="ch-gate-close" type="button" aria-label="关闭会员提示" onClick={() => setGate(null)}><X size={18} /></button>
            <div className="ch-gate-title"><Globe size={16} aria-hidden="true" /> {GATE_COPY[gate].title}</div>
            <p className="ch-gate-desc">{GATE_COPY[gate].desc}</p>
            {GATE_COPY[gate].note && <p className="ch-gate-note">{GATE_COPY[gate].note}</p>}
            <div className="ch-gate-actions">
              {gate === "simulate" && <Button disabled={homeFrozen || sending} onClick={() => { setGate(null); setStrategy("fast"); }}>先用快速直出</Button>}
              {/* 统一收敛到承接页选套餐，不直接跳中转站收银 */}
              <Button
                variant="primary"
                onClick={() => navigate(`/pricing?from=${gate}`)}
              >
                {membership.loggedIn ? "查看会员套餐" : "登录并开通"}
              </Button>
            </div>
          </div>
        </div>
      </OverlayPortal>)}

      {/* 模板简介公开展示，只有使用动作要求登录。 */}
      {assetGateBook && (showingBookActions ?
        <TemplateBookActionsDialog key={assetGateBook.id} portal={shell === "desktop"} book={assetGateBook} busy={useBusy !== null}
          error={useError?.bookId === assetGateBook.id ? useError.message : undefined} onClose={() => setAssetGateBook(null)}
          onConfirm={action => { if (action === "assets") navigate(uiShellHref(`/deconstruction/${encodeURIComponent(assetGateBook.slug)}`, searchParams.toString())); else void useBook(assetGateBook, action); }} />
        : <OverlayPortal enabled={shell === "desktop"}>
        <div className={`ch-gate${shell === "desktop" ? " ch-gate--desk" : ""}`} role="dialog" aria-modal="true" aria-label="天王模板详情" onClick={() => setAssetGateBook(null)}>
          <div className="ch-gate-box" onClick={(e) => e.stopPropagation()}>
            {shell === "desktop" ? <TemplateBookDetail book={assetGateBook} section={assetGateSection} onSection={setAssetGateSection} preview={assetGatePreview} onClose={() => setAssetGateBook(null)} onUse={() => chooseBookAction(assetGateBook)} onPendingAction={() => { prepareBook(assetGateBook); setAssetGateBook(null); }} useBusy={useBusy !== null} /> : <>
            <div className="ch-gate-title">《{assetGateBook.title}》</div>
            <p className="ch-gate-desc">{assetGateBook.description}</p>
            <p className="ch-gate-note">{assetGateBook.ready ? "查看本书的拆解成果，或使用模板创作。" : bookTemplateState(assetGateBook).label}</p>
            <div className="ch-gate-actions">
              <Button onClick={() => setAssetGateBook(null)}>继续浏览</Button>
              {membership.loggedIn && assetGateBook.ready && <Button onClick={() => navigate(`/deconstruction/${encodeURIComponent(assetGateBook.slug)}`)}>查看拆书资产</Button>}
              <Button variant="primary" disabled={assetGateBook.ready && assetGateBook.canUse === false} onClick={() => { if (assetGateBook.ready) chooseBookAction(assetGateBook); else prepareBook(assetGateBook); setAssetGateBook(null); }}>
                {assetGateBook.ready ? membership.loggedIn ? "使用此模板" : "登录使用" : bookTemplateState(assetGateBook).actionLabel}
              </Button>
            </div>
            </>}
          </div>
        </div>
      </OverlayPortal>)}

      {/* 流派模板详情：写法全文 / 名下书目 / 精选智能体，点「用这个流派创作」才选中 */}
      {openGenreTemplate && (() => {
        const info = genres.find((g) => g.id === openGenreTemplate.id);
        return (
          <DetailModal onClose={() => setOpenGenreTemplate(null)}>
            <GenreTeamDetail
              team={genreTeamOf(info ?? {
                id: openGenreTemplate.id, name: openGenreTemplate.name,
              })}
              {...(info ? { genre: info } : {})}
              summonLabel={openGenreTemplate.status === "not_started" ? `参与征稿 · ${openGenreTemplate.name}` : `用这个流派创作 · ${openGenreTemplate.name}`}
              onSummon={() => {
                handleSelectTemplate(openGenreTemplate);
                setOpenGenreTemplate(null);
              }}
              onOpenBook={(bookId) => navigate(`/conversation/${encodeURIComponent(bookId)}`)}
              onOpenAgent={async a => {
                try {
                  const selected = a.uid ? await fetchAgentProfile(a.uid) : a;
                  navigate(`/conversation/${encodeURIComponent(a.graphId)}`, { state: { summonedAgents: [selected] } });
                } catch (error) {
                  setOpenGenreTemplate(null);
                  setSendError(error instanceof Error ? error.message : "智能体资料读取失败，请重试。");
                }
              }}
            />
          </DetailModal>
        );
      })()}

      {/* 模板原型正文预览；可用版本通过既有模板库发布。 */}
      {openAgentPrototype && openAgentPrototype.kind === "agent" && (
        <DetailModal onClose={() => setOpenAgentPrototype(null)}>
          <div className="wb2-md-h">
            <span className="wb2-avatar is-lg is-team">◈</span>
            <div>
              <h2>{openAgentPrototype.name}</h2>
              {openAgentPrototype.role && <div className="wb2-md-from">{openAgentPrototype.role}</div>}
            </div>
          </div>
          <div className="wb2-md-tags">
            <span className="wb2-tag is-flow">模板原型</span>
            {openAgentPrototype.tags.map((tag) => <span key={tag} className="wb2-tag">{tag}</span>)}
          </div>
          {openAgentPrototype.status === "not_started" && Boolean(openAgentPrototype.bountyYuan)
            ? <button className="wb2-summon" onClick={() => { prepareTemplateBounty(openAgentPrototype); setOpenAgentPrototype(null); }}>
                <Zap size={14} /> 参与征稿 · {openAgentPrototype.name}
              </button>
            : <button className="wb2-summon" disabled title="请在模板库发布固定版本后选用">
                <Zap size={14} /> 尚未发布为可用模板 · {openAgentPrototype.name}
              </button>}
          <div className="wb2-md-sec">模板正文</div>
          <div className="wb2-md-body">
            <PrototypeContent slug={openAgentPrototype.id} />
          </div>
        </DetailModal>
      )}

      {/* ── 主内容 ── */}
      {rewardBook?.assetId && rewardBook.bountyYuan && <PredefinedBookRewardDialog book={{ assetId: rewardBook.assetId, title: rewardBook.title, amountYuan: rewardBook.bountyYuan, author: rewardBook.author, coverUrl: rewardBook.coverUrl }}
        onClose={() => setRewardBook(null)} onStarted={slug => { setRewardBook(null); navigate(`/deconstruction/${encodeURIComponent(slug)}`); }} />}
      <div className={`main-content${shell === "desktop" ? " create-workspace" : ""}`} style={shell === "web" ? { flex:1, maxWidth:1160, margin:"0 auto", padding:"0 24px 40px", width:"100%" } : undefined}>
        <section className="create-browse" aria-label="浏览创作素材">
          {shell === "web" ? <>
            {hero}{composer}
          </> : isDesktopHome ? null : hero}
          <div className={`ch-tabs${tabsTrack.dragging ? " is-dragging" : ""}`} role="group" aria-label="创作资源" ref={tabsTrack.ref} {...tabsTrack.handlers}>{MAIN_TABS.map(({key,label,icon:Icon,color}) => <button key={key} className="ch-tab" data-tab={key} aria-pressed={mainTab === key} onClick={() => selectMainTab(key)}><span className="ch-dot" style={{background:color}} aria-hidden="true" /><Icon size={15} aria-hidden="true" />{label}</button>)}</div>
          {isDesktopHome ? <DeskHome templates={prioritizeBookTemplates(bookTemplates)} useBusy={useBusy} useError={useError}
            onSeed={(seed, cardId) => pickBrainstorm(seed, cardId)}
            onAskAdvisor={(text, skill) => {
              if (homeFrozen || sendLock.current) return;
              setSummoned(previous => ({ ...previous, skills: [...previous.skills.filter(item => (item.assetId ?? item.id) !== (skill.assetId ?? skill.id)), skill] }));
              pickBrainstorm(text);
            }}
            onOpenTemplate={(book, section) => openAssetDetail(book, section, null)} onUseTemplate={chooseBookAction} onPendingTemplate={prepareBook}
          /> : resourcePanel}
        </section>
        {shell === "desktop" && composer}
        </div>
      </div>
    );
  }

  /**
   * 分身原型正文——渐进式加载（老板 2026-10-09）：列表只带元数据，
   * 点开详情才按 slug 拉正文，空壳显示征稿引导。
   */
  function PrototypeContent({ slug }: { readonly slug: string }) {
    const [state, setState] = useState<{ loading: boolean; content: string; error: string | null }>({ loading: true, content: "", error: null });
    useEffect(() => {
      let alive = true;
      const controller = new AbortController();
      setState({ loading: true, content: "", error: null });
      fetchAgentPrototypeDetail(slug, AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]))
        .then(r => { if (alive) setState({ loading: false, content: r.content, error: null }); })
        .catch(e => { if (alive) setState({ loading: false, content: "", error: e instanceof Error ? e.message : "正文读取失败" }); });
      return () => { alive = false; controller.abort(); };
    }, [slug]);
    if (state.loading) return <p className="wb2-md-bio" role="status">正在读取模板正文…</p>;
    if (state.error) return <p className="wb2-md-bio" role="alert">{state.error}</p>;
    return state.content
      ? <AgentMarkdown text={state.content} />
      : <p className="wb2-md-bio">这个分类还虚位以待——点网格最后的「召唤智能体新增」，按现有模板格式起草一份。</p>;
  }

  /* ── 已选模板提示条 ── */
  function SelectedTemplateBanner({ template, onClear, intent, error }: {
    template: Template;
    onClear: () => void;
    intent: "create" | "deconstruct";
    error?: string;
  }) {
    const label =
      template.kind === "book"
        ? `《${template.title}》${template.author ? ` · ${template.author}` : ""}`
        : template.kind === "genre"
        ? `「${template.name}」流派`
        : `「${template.name}」天王分身`;
    const deconstructing = intent === "deconstruct";

    return (
      <div style={{ marginBottom: 12 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "8px 12px",
            borderRadius: "var(--radius-sm)",
            background: deconstructing ? "var(--warn-soft)" : "var(--accent-soft)",
            fontSize: 12,
            color: deconstructing ? "var(--warn)" : "var(--accent)",
          }}
        >
          {deconstructing ? <Layers size={14} /> : <Wand2 size={14} />}
          <span>
            {deconstructing ? "要拆的书：" : "已选模板："}<strong>{label}</strong>
          </span>
          <button onClick={onClear} aria-label="清除已选模板" style={{ marginLeft: "auto", color: "var(--muted)" }}>
            <X size={14} />
          </button>
        </div>
        {/* 拆书是另一条路，得说清楚，否则用户以为点下去是开始写 */}
        {deconstructing && (
          <p style={{ margin: "6px 2px 0", fontSize: 12, color: "var(--muted)", lineHeight: 1.7 }}>
            这会把这本书拆进知识图谱（角色、势力、关系、逆向大纲），拆完才能拿它二创。
            不是开始写一本新书。
          </p>
        )}
        {error && (
          <p style={{ margin: "6px 2px 0", fontSize: 12, color: "var(--warn)" }}>{error}</p>
        )}
      </div>
    );
  }

/* ── 模板卡片 ── */
export function TemplateCard({
  template,
  isSelected,
  highlighted,
  onSelect,
  onDeconstruct,
  onUse,
  busy,
  useDisabled,
}: {
  template: Template;
  isSelected: boolean;
  /** 从 URL ?genre= 进入时高亮对应流派卡片，不触发选中逻辑。 */
  highlighted?: boolean;
  onSelect: () => void;
  /** 未拆书的书目：点它去拆。拆完才有资产可用。 */
  onDeconstruct?: () => void;
  /** 已拆完的书：卡片上的「去二创」——挂载进输入框（卡片本体点击是看资产）。 */
  onUse?: () => void;
  /** 正在挂载这本书的资产（拉 Skill + 专家团）。 */
  busy?: boolean;
  useDisabled?: boolean;
}) {
  const title = template.kind === "book" ? template.title : template.name;
  const subtitle = template.kind === "book" ? template.author : template.kind === "genre" ? "流派模板" : template.role;
  const bountyYuan = template.kind === "book" ? template.bountyYuan : template.status === "not_started" ? template.bountyYuan : 0;

  // 封面跟模板是同一条数据（列表接口已带 coverUrl，库里的永久路径、不含域名），
  // 这里按部署环境拼上后端源直接展示；没带封面就落统一兜底引擎（无字底图，
  // 书名/副题由下面那层 HTML 海报文字统一叠加——真封面和兜底同一条叠字路）。
  const coverSrc = template.coverUrl ? apiUrl(template.coverUrl) : null;
  const coverBg = coverSrc
    ? "var(--line)"
    : `url("${fallbackCoverArt(title, {
      genre: template.kind === "book" ? template.genre : template.name,
    })}") center/cover no-repeat`;

  const state = template.kind === "book" ? bookTemplateState(template) : null;
  const progress = state?.progress;
  const failed = state?.failed;
  const description = template.description.trim() || (template.kind === "book"
    ? progress ? "拆书尚未完成，可查看进度与待处理步骤。"
      : failed ? "拆书未完成，请查看失败原因。"
      : template.ready ? "拆书资产已就绪，可查看或用于二创。"
      : "尚未拆书，拆解后可用于二创。"
    : "暂无简介，可打开查看详情。");
  const action = progress || failed ? onSelect : onUse ?? onDeconstruct;
  const actionLabel = progress ? "查看进度" : failed ? "查看失败原因" : onUse ? busy ? "挂载中…" : useDisabled ? "暂不可二创" : "去二创" : "去拆书";

  return (
    <article className="home-template-card"
      onClick={onSelect}
      style={{
        display: "flex",
        flexDirection: "column",
        borderRadius: "var(--radius)",
        overflow: "hidden",
        border: isSelected || highlighted ? "2px solid var(--accent)" : "1px solid var(--line)",
        background: "var(--panel)",
        boxShadow: isSelected || highlighted ? "var(--shadow-lg)" : "var(--shadow)",
        transition: "all 0.2s",
        textAlign: "left",
      }}
    >
      {/* 封面是查看详情/进度的独立键盘入口，操作按钮不再嵌套在按钮内。 */}
      <button type="button" className="home-template-cover" aria-label={template.kind === "agent" ? `查看${title}模板原型` : `查看${title}${progress ? "拆书进度" : "详情"}`} onClick={event => { event.stopPropagation(); onSelect(); }}
        style={{
          aspectRatio: "3/4",
          width: "100%",
          flexShrink: 0,
          textAlign: "left",
          border: 0,
          background: coverBg,
          position: "relative",
          display: "flex",
          alignItems: "flex-end",
          padding: 12,
        }}
      >
        {coverSrc && <img src={coverSrc} alt="" loading="lazy" decoding="async" width={240} height={320}
          style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover" }} />}
        {/* 两枚角标同排 flex：奖励金额永不截断（shrink 0），空间不足时状态角标先省略（shrink 1），替代旧的 42% 魔法上限 */}
        <span style={{ position: "absolute", top: 8, left: 8, right: 8, display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
          <span
            title={template.kind === "book" && !template.bountyYuan && template.visibility === "private" ? "仅自己可见" : undefined}
            style={{
              padding: "2px 8px", borderRadius: 999,
              background: bountyYuan ? "var(--accent)" : "rgba(0,0,0,0.5)",
              color: "rgb(255 255 255)",
              fontSize: 12,
              fontWeight: 600,
              backdropFilter: "blur(4px)",
              flexShrink: 0,
            }}
          >
            {bountyYuan ? <><Coins size={12} strokeWidth={2.4} aria-hidden style={{ verticalAlign: "-2px", marginRight: 4 }} />奖赏<b>¥{bountyYuan}</b></> : template.kind === "book" ? template.visibility === "private" ? <Lock size={12} aria-label="仅自己可见" style={{ display: "block", margin: "2px 0" }} /> : (template.unlockPriceYuan ?? 0) > 0 ? `¥${template.unlockPriceYuan!.toFixed(2)}` : "免费" : template.kind === "genre" ? "天王流派" : "天王分身"}
          </span>
          {template.kind !== "book" && template.status === "not_started" && (
            <span style={{ padding: "2px 8px", borderRadius: 999, background: "rgba(0,0,0,.42)", color: "rgb(255 255 255)", fontSize: 12, fontWeight: 600, backdropFilter: "blur(4px)", flexShrink: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              虚位以待
            </span>
          )}
          {template.kind === "book" && (
            <span
              style={{
                padding: "2px 8px", borderRadius: 999,
                background: template.ready ? "rgba(232,89,12,.92)"
                  : template.status === "in_progress" || template.status === "partial" ? "rgba(14,116,180,.92)"
                  : template.status === "failed" ? "rgba(220,38,38,.88)"
                  : "rgba(0,0,0,.42)",
                color: "rgb(255 255 255)", fontSize: 12, fontWeight: 600, backdropFilter: "blur(4px)",
                flexShrink: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
              }}
            >
              {busy ? "挂载中…"
                : template.ready ? useDisabled ? "已拆书 · 暂不可用" : "已拆书 · 可用"
                : template.status === "in_progress" || template.status === "partial" ? "拆书中…"
                : template.status === "failed" ? "拆书失败"
                : template.bountyYuan ? "待认领" : "待拆 · 可认领"}
            </span>
          )}
        </span>

        <>
          <div
            style={{
              position: "absolute",
              inset: 0,
              background: "linear-gradient(to top, rgba(0,0,0,0.7) 0%, transparent 50%)",
            }}
          />
          <div style={{ position: "relative", color: "rgb(255 255 255)" }}>
            <div style={{ fontSize: 14, fontWeight: 700 }}>{title}</div>
            {subtitle && <div style={{ fontSize: 12, opacity: 0.8 }}>{subtitle}</div>}
          </div>
        </>
      </button>

      {/* 信息 */}
      <div className="home-template-body">
        {template.kind === "book" && Boolean(template.bountyYuan) && <small style={{ color: "var(--accent)" }}>首完并公开 · 奖励 ¥{template.bountyYuan}</small>}
        {(template.tags.length > 0 || (template.kind === "agent" && template.category)) && <div className="home-template-tags">
          {/* 智能体模板：分类是库里的字段（asset_category），有就置顶展示 */}
          {template.kind === "agent" && template.category && (
            <span
              style={{
                padding: "2px 6px", borderRadius: 999, background: "var(--warn-soft)",
                color: "var(--warn)", fontSize: 12, fontWeight: 600,
              }}
            >
              {agentTypeOf(template.category).label}
            </span>
          )}
          {[...new Set(template.tags)].slice(0, 2).map((tag) => (
            <span
              key={tag}
              style={{
                padding: "2px 6px",
                borderRadius: 999,
                background: "var(--accent-soft)",
                color: "var(--accent)",
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              {tag}
            </span>
          ))}
        </div>}
        <p className="home-template-description" title={description}
          style={{
            fontSize: 12,
            color: "var(--muted)",
            lineHeight: 1.5,
            display: "-webkit-box",
            WebkitLineClamp: 2,
            WebkitBoxOrient: "vertical",
            overflow: "hidden",
          }}
        >
          {description}
        </p>
        {action && <Button className="home-template-action" size="sm" disabled={!!busy || (!!onUse && !!useDisabled)}
          title={onDeconstruct && !progress && !failed ? "拆完后可公开为模板" : undefined}
          onClick={event => { event.stopPropagation(); event.currentTarget.focus(); action(); }}>{actionLabel}</Button>}
      </div>
    </article>
  );
}


/* ── 创作引擎挡位（仿真推演开关的重设计）───────────────────────────────
 * 老板 2026-10-05 定案：旧「仿真推演 · 开/关」pill 没人知道是干嘛的。
 * 新形态照「完全访问」那颗：暖橙醒目下拉，图标+档位名+小字描述。
 * 2026-10-19 用户裁决：挡位只属于长篇小说，只剩快速直出 / 仿真推演两档；
 * 通用模式升级为芯片轨第一种表单（默认），不再是挡位。
 * 非会员选推演档触发既有会员墙（setGate("simulate")）。 */
function SimulationEnginePicker({ strategy, canSimulate, onPick, desktop, disabled }: {
  readonly strategy: CreationStrategy;
  readonly canSimulate: boolean;
  readonly onPick: (next: CreationStrategy) => void;
  readonly desktop?: boolean;
  readonly disabled?: boolean;
}) {
  const simulate = strategy === "simulate";
  const [open, setOpen] = useState(false);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  /** 菜单用 fixed 定位：对齐触发器右缘、贴其上方——卡片 overflow 不会裁掉它。 */
  const [pos, setPos] = useState<{ right: number; bottom: number } | null>(null);
  const menuId = useRef(`sim-engine-${Math.random().toString(36).slice(2, 8)}`);
  const syncPos = () => {
    const r = triggerRef.current?.getBoundingClientRect();
    const width = document.getElementById(menuId.current)?.getBoundingClientRect().width ?? 300;
    if (r) setPos({ right: Math.max(12, Math.min(window.innerWidth - r.right, window.innerWidth - width - 12)), bottom: window.innerHeight - r.top + 8 });
  };
  useEffect(() => {
    if (!open) return;
    syncPos();
    // 菜单 portal 到 body，不算「外点」——只认 trigger 和菜单自身以外的按下，
    // 否则 mousedown 先关菜单、click 落空，选项一次都点不中（2026-10-05 实测踩过）。
    const off = (e: MouseEvent) => {
      const t = e.target as Node;
      if (rootRef.current?.contains(t) || document.getElementById(menuId.current)?.contains(t)) return;
      setOpen(false);
    };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    const dismiss = () => setOpen(false);
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", esc);
    window.addEventListener("scroll", dismiss, { capture: true, passive: true });
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("mousedown", off);
      document.removeEventListener("keydown", esc);
      window.removeEventListener("scroll", dismiss, { capture: true });
      window.removeEventListener("resize", dismiss);
    };
  }, [open]);

  const pick = (next: CreationStrategy) => {
    if (disabled) return;
    onPick(next);
    setOpen(false);
  };

  return (
    <div className="sim-engine" ref={rootRef}>
      <button
        type="button" ref={triggerRef}
        disabled={disabled}
        className={`sim-engine-trigger is-current${desktop ? ` ${buttonClass({ variant: "ghost" })}` : ""}`}
        aria-haspopup="menu" aria-expanded={open} aria-controls={menuId.current}
        title="选择长篇的创作方式：快速直出或仿真推演"
        onClick={() => setOpen(v => !v)}
      >
        <Radar size={15} className="sim-engine-icon" aria-hidden="true" />
        <span className="sim-engine-name">{simulate ? "仿真推演" : "快速直出"}</span>
        <ChevronDown size={13} className={`sim-engine-caret${open ? " is-open" : ""}`} aria-hidden="true" />
      </button>
      {open && createPortal(
        <div className="sim-engine-menu" id={menuId.current} role="menu" aria-label="创作引擎"
          style={pos ? { right: pos.right, bottom: pos.bottom } : undefined}>
          <button type="button" role="menuitemradio" aria-checked={strategy === "fast"}
            className={`sim-engine-option${strategy === "fast" ? " is-current" : ""}`}
            onClick={() => pick("fast")}>
            <span className="sim-engine-option-head">
              <Zap size={15} aria-hidden="true" />
              <span className="sim-engine-option-name">快速直出</span>
              {strategy === "fast" && <Check size={14} className="sim-engine-option-check" aria-hidden="true" />}
            </span>
            <span className="sim-engine-option-desc">六师编排直接开写，速度优先。适合练手、短篇和赶时间。</span>
          </button>
          <button type="button" role="menuitemradio" aria-checked={simulate}
            className={`sim-engine-option is-simulate${simulate ? " is-current" : ""}`}
            onClick={() => pick("simulate")}>
            <span className="sim-engine-option-head">
              <Radar size={15} aria-hidden="true" />
              <span className="sim-engine-option-name">仿真推演</span>
              {!canSimulate && <span className="sim-engine-option-member"><Lock size={11} />会员</span>}
              {simulate && <Check size={14} className="sim-engine-option-check" aria-hidden="true" />}
            </span>
            <span className="sim-engine-option-desc">天衍引擎先推演世界、人物与命运走向，再动笔写正文——更慢，但世界是活的。</span>
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
}
