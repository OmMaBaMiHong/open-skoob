import { skillSelectionKey } from "../types/composer";
import { agentKindLabel } from "../../../engine-contracts/src/catalog-classification";
import { DEFAULT_PERSONA_SEQUENCE, PERSONA_STAGES, personaStageLabel, type PersonaStage } from "../../../engine-contracts/src/persona-profile";
import { useComposerPersonas } from "../hooks/use-composer-personas";
/**
 * AgentsPage —— 智能体 · 技能 · 连接器
 *
 * 结构参考 WorkBuddy，但有一处本质区别：
 *   **我们的智能体不是预置商品，是每本小说创作时自动沉淀出来的。**
 *   写一本书 = 长出一个领域 = 长出一支这个领域的专家团。
 *
 * 智能体分区是父子孙三层：
 *   流派专家团（父）  流派写法 + 这个分类下的所有书 —— 图谱 HAS_GENRE 边真实聚合
 *   书的专家团（子）  一本书的设定 + 它沉淀的全部智能体
 *   单个智能体（孙）  一张 14 字段档案卡
 * 顶部卡片轨道是流派层，下面「专家团」网格是书层，成员在各自书团中查找，
 * 弹层里逐级钻取（流派 → 书 → 智能体）。
 *
 * 三个顶层分区：
 *   智能体   图谱资产（跨书永久沉淀）+ 专家团（多个智能体的组合）
 *   技能     17 个 skill，召唤走 requestedSkills
 *   连接器   外部服务集成（联网检索 / 通知渠道；MCP 尚未接入）
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SegmentThumb } from "../components/ui/SegmentThumb";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  Compass, Feather, Mountain, Package, PenLine, Puzzle, Shield, type LucideIcon,
  Loader2, Search, Users, UserRound, Wrench, Plug,
  Zap, CheckCircle2, Circle, Plus, Check, Pencil, Trash2, Store,
} from "lucide-react";
import { FeatureGateModal, MemberLockChip } from "../components/FeatureGate";
import { useFeatureAllowed } from "../hooks/use-features";
import { BookCover } from "../components/BookCover";
import {
  fetchSkills, fetchSkill, fetchAgentTeamDirectory, fetchAgentCards, fetchAgentProfile, fetchTeamProfiles, fetchGenres,
  fetchResearchSearch, fetchNotify,
  fetchSkillStore, installSkill, uninstallSkill, deleteSkill, setSkillEnabled, fetchStyleAssets, type StyleAssetItem,
  fetchAgentTemplates, deleteAgentTemplate, fetchPersonaDetail,
  type PersonaDetail,
  type SkillInfo, type SkillStoreItem, type AgentTeamSummary, type GraphAgent, type AgentJourney, type AgentLineage, type AgentRealm, type ResearchSearchConfig,
  type GenreInfo, type AgentTemplateInfo,
  fetchDeconstructionMasters, type DeconstructionMaster,
} from "../lib/api";
import { skillMedia } from "../components/SkillMedia";
import { tierStyle, agentTypeOf, tierLabel } from "../types/experts";
import { useInstalledSkills } from "../hooks/use-installed-skills";
import { SKILL_GROUPS, isWritingAdvisor, isSourceTeam, skillGroupOf } from "../types/skills";
import { SkillFormModal, skillToForm, type SkillFormValues } from "../components/SkillFormModal";
import { SkillDetail } from "../components/SkillDetail";
import {
  SIX_MASTER_TEAM, bookTeamOf, deconstructionTeamOf, genreTeamOf, type ExpertTeam,
} from "../types/teams";
import { useI18n } from "../i18n";
import { apiUrl } from "../lib/api-origin";
import { readAuth } from "../lib/auth-storage";
import { DetailModal, GenreTeamDetail, useGenreCategoryLabel } from "../components/GenreTeamDetail";
import { AgentMarkdown } from "../components/agent/AgentMarkdown";
import type { ComposerPersona } from "../hooks/use-composer-personas";
import { Button } from "../components/ui/Button";

type Zone = "agents" | "skills" | "connectors";
type PersonaStageTab = "all" | `${PersonaStage}` | "none";
const PERSONA_STAGE_TABS: ReadonlyArray<readonly [PersonaStageTab, string]> = [
  ["all", "全部"],
  ...PERSONA_STAGES.map(({ stage, label }) => [String(stage) as `${PersonaStage}`, label] as const),
  ["none", "待完善"],
];

/* ── 技能卡表达力：封面位（资产媒体 → 分组图标兜底）+ 标题 + 何时用 + 作者/版本 ── */

const GROUP_ICONS: Readonly<Record<string, { Icon: LucideIcon; label: string }>> = {
  "style": { Icon: Feather, label: "写作风格" },
  "creation": { Icon: Compass, label: "创作流程" },
  "writing-craft": { Icon: PenLine, label: "写作规范" },
  "quality": { Icon: Shield, label: "质量门禁" },
  "genre": { Icon: Mountain, label: "天王流派" },
  "external": { Icon: Package, label: "外部技能" },
  "builtin": { Icon: Puzzle, label: "平台技能" },
  "other": { Icon: Wrench, label: "技能" },
};

function SkillCardFace({ skill, author }: { readonly skill: SkillInfo; readonly author?: string }) {
  const group = skillGroupOf(skill);
  const icon = GROUP_ICONS[group.id] ?? GROUP_ICONS.other!;
  const cover = skillMedia(skill).image;
  return (
    <>
      {cover
        ? <div className="wb2-card-cover"><img src={cover} alt="" loading="lazy" /></div>
        : <div className="wb2-card-cover is-fallback"><icon.Icon aria-hidden size="1em" /></div>}
      <div className="wb2-card-h">
        <div className="wb2-card-id">
          <div className="wb2-card-t">{skill.name}</div>
          <code className="wb2-card-s">{author ? `${author} · ${icon.label}` : icon.label}{skill.version ? ` · v${skill.version}` : ""}</code>
        </div>
      </div>
      <p className="wb2-card-d">{skill.whenToUse || skill.description}</p>
    </>
  );
}

/** 搜索命中：名字 / id / 何时用 / 描述。 */
function skillHit(skill: SkillInfo, kw: string): boolean {
  if (!kw) return true;
  return [skill.name, skill.id, skill.whenToUse, skill.description, ...(skill.triggers ?? [])]
    .some(value => value?.toLowerCase().includes(kw));
}

const MARKET_GROUPS = SKILL_GROUPS.filter(g => !["source-team", "strategist", "other"].includes(g.id))
  .map(g => ({ id: g.id, label: g.label }));
const FRESH_WINDOW_MS = 14 * 24 * 3600 * 1000;

/** 市场清单：过滤（分类+搜索）+ 排序（热门=后端安装榜；最新=更新时间）+ 新/可更新标记。 */
function marketList(store: ReadonlyArray<SkillStoreItem>, mine: ReadonlyArray<SkillInfo>, category: string, sort: "hot" | "new", kw: string) {
  const myVersion = new Map(mine.filter(s => s.assetId).map(s => [s.assetId!, s.version ?? 0]));
  const entries = store
    .filter(s => !isWritingAdvisor(s) && !isSourceTeam(s))
    .filter(s => (category === "all" || skillGroupOf(s).id === category) && skillHit(s, kw))
    .map(s => {
      const fresh = s.updatedAt ? Date.now() - new Date(s.updatedAt).getTime() < FRESH_WINDOW_MS : false;
      const installedVersion = myVersion.get(s.assetId ?? "");
      const updatable = installedVersion !== undefined && (s.version ?? 0) > installedVersion;
      return { s, fresh, updatable };
    });
  if (sort === "new") entries.sort((a, b) => String(b.s.updatedAt ?? "").localeCompare(String(a.s.updatedAt ?? "")));
  return entries;
}
/**
 * 智能体分区：小说人物/设定跟随作品专家团；自建分身和创作顾问独立。
 *   agents    自建分身模板
 *   books     作品专家团（每本书一支；asset type='book' 的载体）
 *   platform  平台专家团（工具型内置团；asset type='team', team_kind='builtin'）
 */
type AgentView = "agents" | "advisors" | "books" | "platform";

interface Connector {
  readonly id: string;
  readonly name: string;
  readonly desc: string;
  readonly connected: boolean;
  readonly status: string;
}

export function AgentsPage() {
  // 专家团会员化（2026-10-04）：浏览永远开放（获客面），召唤/对话在动作上加锁——
  // 不再整页拦会员（整页拦会让「可以看资源」变成空话）。
  return <AgentsPageInner />;
}

function AgentsPageInner() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const requestedTeam = params.get("team");
  const openedTeamLink = useRef<string | null>(null);
  const { t } = useI18n();
  const categoryLabel = useGenreCategoryLabel();
  const [zone, setZone] = useState<Zone>("agents");
  const [view, setView] = useState<AgentView>("books");
  const personas = useComposerPersonas(zone === "agents" && view === "advisors", "ready");
  const [q, setQ] = useState("");

  const [skills, setSkills] = useState<ReadonlyArray<SkillInfo>>([]);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsError, setSkillsError] = useState(false);
  const [cloudUnavailable, setCloudUnavailable] = useState(false);
  const [teamSummaries, setTeamSummaries] = useState<ReadonlyArray<AgentTeamSummary>>([]);
  const [genres, setGenres] = useState<ReadonlyArray<GenreInfo>>([]);
  const [connectors, setConnectors] = useState<ReadonlyArray<Connector>>([]);
  /** 拆书专家团（后端 masters.ts 是定义源，前端不抄）。 */
  const [masters, setMasters] = useState<ReadonlyArray<DeconstructionMaster>>([]);
  /** 技能市场（全量 + 安装计数 + isMine）与自建分身模板。 */
  const [storeSkills, setStoreSkills] = useState<ReadonlyArray<SkillStoreItem>>([]);
  /** 技能市场：分类筛选与排序（热门=安装数降序，最新=更新时间降序）。 */
  const [marketCategory, setMarketCategory] = useState<string>("all");
  const [marketSort, setMarketSort] = useState<"hot" | "new">("hot");
  const [templates, setTemplates] = useState<ReadonlyArray<AgentTemplateInfo>>([]);
  const [skillMarket, setSkillMarket] = useState(false);
  const [skillModal, setSkillModal] = useState<SkillFormValues | "new" | null>(null);
  const [skillErr, setSkillErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState(false);
  const [reload, setReload] = useState(0);

  /** 详情弹层：智能体 或 专家团（流派团走独立的集群弹层） */
  const [openAgent, setOpenAgent] = useState<GraphAgent | null>(null);
  const [openTeam, setOpenTeam] = useState<ExpertTeam | null>(null);
  const [openGenre, setOpenGenre] = useState<ExpertTeam | null>(null);
  // 专家团会员闸：流派/拆书专家团的召唤动作要会员；自己书的团免费。
  const summonAllowed = useFeatureAllowed("agents.summon");
  const [genreGate, setGenreGate] = useState(false);
  const [openAgentLocked, setOpenAgentLocked] = useState(false);
  const [openSkill, setOpenSkill] = useState<SkillInfo | null>(null);
  const [personaStageTab, setPersonaStageTab] = useState<PersonaStageTab>("all");
  const [openPersona, setOpenPersona] = useState<ComposerPersona | null>(null);
  const { isInstalled, toggle: toggleSkill, installed } = useInstalledSkills();

  /*
   * 首屏只取作品团人数摘要与流派卡片；两者独立展示，不等待画像和图谱。
   * 成员、平台团定义、技能与连接器在用户打开对应视图/详情时加载。
   */
  const loadedZones = useRef(new Set<string>());
  const ensureLoaded = useCallback((key: string, run: () => void) => {
    if (loadedZones.current.has(key)) return;
    loadedZones.current.add(key);
    run();
  }, []);
  const loadSkills = useCallback(() => {
    setSkillsLoading(true); setSkillsError(false);
    void fetchSkills({ summary: true }).then(setSkills).catch(() => setSkillsError(true)).finally(() => setSkillsLoading(false));
  }, []);

  const teamDirectoryRequest = useRef<ReturnType<typeof fetchAgentTeamDirectory> | null>(null);
  const genreDirectoryRequest = useRef<ReturnType<typeof fetchGenres> | null>(null);
  useEffect(() => {
    let alive = true;
    setLoading(true); setListError(false);
    const teamRequest = teamDirectoryRequest.current ??= fetchAgentTeamDirectory();
    void teamRequest.then(data => { if (alive) { setTeamSummaries(data.teams); setCloudUnavailable(data.cloudStatus === "unavailable"); } })
      .catch(() => { if (alive) setListError(true); })
      .finally(() => { if (teamDirectoryRequest.current === teamRequest) teamDirectoryRequest.current = null; if (alive) setLoading(false); });
    const genreRequest = genreDirectoryRequest.current ??= fetchGenres({ card: true });
    void genreRequest.then(data => { if (alive) setGenres(data); }).catch(() => undefined).finally(() => { if (genreDirectoryRequest.current === genreRequest) genreDirectoryRequest.current = null; });
    return () => { alive = false; };
  }, [reload]);

  useEffect(() => {
    if (zone === "skills" || (zone === "agents" && view === "advisors")) {
      ensureLoaded("skills", loadSkills);
      if (zone === "skills") ensureLoaded("skill-store", () => { void fetchSkillStore().then(setStoreSkills).catch(() => undefined); });
    }
    if (zone === "connectors") {
      ensureLoaded("connectors", () => {
        void Promise.all([
          fetchResearchSearch().catch((): ResearchSearchConfig => ({ enabled: false })),
          fetchNotify().catch(() => ({})),
        ]).then(([rs, nt]) => {
          const notifyChannels = ["feishu", "telegram", "webhook", "wechatWork"] as const;
          const notifyNames: Record<string, string> = {
            feishu: "飞书", telegram: "Telegram", webhook: "Webhook", wechatWork: "企业微信",
          };
          setConnectors([
            {
              id: "research-search", name: "联网检索",
              desc: `创作时联网查证事实（provider: ${rs.provider ?? "tavily"}）`,
              connected: rs.enabled, status: rs.enabled ? "已启用" : "未启用",
            },
            ...notifyChannels.map((c) => {
              const cfg = (nt as Record<string, { enabled?: boolean } | undefined>)[c];
              return {
                id: `notify-${c}`, name: `${notifyNames[c]}通知`,
                desc: "章节完成 / 编排异常时推送到该渠道",
                connected: Boolean(cfg?.enabled), status: cfg?.enabled ? "已连接" : "未配置",
              };
            }),
            {
              id: "mcp", name: "MCP 服务",
              desc: "接入第三方 MCP / 外部工具服务",
              connected: false, status: "尚未接入",
            },
          ]);
        });
      });
    }
    if (zone === "agents" && view === "agents") {
      ensureLoaded("templates", () => {
        void fetchAgentTemplates({ scope: "mine" }).then(setTemplates).catch(() => undefined);
      });
    }
    if (zone === "agents" && view === "platform") {
      ensureLoaded("platform", () => {
        void fetchDeconstructionMasters().then(setMasters).catch(() => undefined);
      });
    }
  }, [zone, view, ensureLoaded, loadSkills]);

  /* ── 技能：安装/卸载走订阅接口（计数在服务端），本地 store 只管召唤队列 ── */
  const refreshSkillData = useCallback(() => {
    void fetchSkills({ summary: true }).then(setSkills).catch(() => undefined);
    void fetchSkillStore().then(setStoreSkills).catch(() => undefined);
  }, []);

  const skillInstalled = (skill: SkillInfo) => storeSkills.find(item => skillSelectionKey(item) === skillSelectionKey(skill))?.installed
    ?? (isInstalled(skillSelectionKey(skill)) || isInstalled(skill.id));
  const toggleSkillApi = useCallback(async (skill: SkillInfo) => {
    const id = skill.assetId ?? skill.id;
    const key = skillSelectionKey(skill);
    setSkillErr(null);
    try {
      const on = skillInstalled(skill);
      const result = on ? await uninstallSkill(id) : await installSkill(id);
      if (result?.message) setSkillErr(result.message);
      if (result?.changed === false && !on) return;
      if (on && isInstalled(skill.id)) toggleSkill(skill.id);
      if (isInstalled(key) !== !on) toggleSkill(key);
      refreshSkillData();
    } catch (e) {
      setSkillErr((e as Error).message);
    }
  }, [isInstalled, toggleSkill, installed, storeSkills, refreshSkillData]);

  const removeSkill = useCallback(async (s: SkillInfo | SkillStoreItem) => {
    if (!window.confirm(`删除技能「${s.name}」？已安装它的人仍可继续使用，市场里不再展示。`)) return;
    setSkillErr(null);
    try {
      await deleteSkill(s.id);
      refreshSkillData();
    } catch (e) {
      setSkillErr((e as Error).message);
    }
  }, [refreshSkillData]);

  /** 启停已安装技能：停用=留着先不用（保留安装与市场计数），启用=恢复参与。 */
  const toggleSkillEnabled = useCallback(async (s: SkillInfo) => {
    setSkillErr(null);
    try {
      await setSkillEnabled(s.assetId ?? s.id, s.enabled === false);
      refreshSkillData();
    } catch (e) {
      setSkillErr((e as Error).message);
    }
  }, [refreshSkillData]);

  /* ── 自建分身模板：删除（编辑走 /agents/new?id= 表单页） ── */
  const myTemplates = useMemo(() => templates.filter((t) => t.isMine && (!q.trim() || [t.zhName, t.name, t.id].some(value => value?.toLowerCase().includes(q.trim().toLowerCase())))), [templates, q]);

  const removeTemplate = useCallback(async (t: AgentTemplateInfo) => {
    if (!window.confirm(`删除自建分身「${t.zhName || t.name}」？删除后不可恢复。`)) return;
    try {
      await deleteAgentTemplate(t.id);
      setTemplates((prev) => prev.filter((x) => x.id !== t.id));
    } catch (e) {
      window.alert(`删除失败：${(e as Error).message}`);
    }
  }, []);

  /* ── 专家团：内置六师 + 内置拆书团 + 每本书一支 ── */
  const teams = useMemo<ReadonlyArray<ExpertTeam>>(() => {
    const bookTeams = teamSummaries.map(summary => {
      const team = bookTeamOf(summary.bookId, summary.title, []);
      const scope = summary.sourceScope;
      return { ...team, tagline: (summary.resourceOrigin === "cloud" ? "云端 · " : "") + (scope
        ? `${summary.agentCount} 条人物与设定资料 · ${scope.analyzedChapters === null ? "拆书成果持续更新" : `已分析 ${scope.analyzedChapters}/${scope.totalChapters} 章`}`
        : `${summary.agentCount} 条人物与设定资料 · 沉淀自本书创作`) };
    });
    // 拆书团要等接口回来才有；masters 为空时不塞一支空团进去。
    const builtin = masters.length
      ? [SIX_MASTER_TEAM, deconstructionTeamOf(masters)]
      : [SIX_MASTER_TEAM];
    return [...builtin, ...bookTeams];
  }, [teamSummaries, masters]);

  // Home cards link to the existing team detail, resolved from the authorized roster.
  useEffect(() => {
    if (!requestedTeam || openedTeamLink.current === requestedTeam) return;
    const team = teams.find(team => team.id === requestedTeam);
    if (!team) return;
    openedTeamLink.current = requestedTeam;
    setZone("agents"); setView(team.kind === "book" ? "books" : "platform");
    setOpenTeam(team);
  }, [requestedTeam, teams]);

  /* ── 流派专家团：父层。统计是 HAS_GENRE 边数出来的真数，分类是流派 md 的真实 category ── */
  const genreTeams = useMemo(() => genres.map(genreTeamOf), [genres]);
  const teamByGenreId = useMemo(
    () => new Map(genreTeams.map((t) => [t.id.replace(/^genre:/, ""), t])),
    [genreTeams],
  );
  /** 按真实大类分组：轨道上一张卡片 = 一个大类，组内按集群规模排。 */
  const genreGroups = useMemo(() => {
    const m = new Map<string, GenreInfo[]>();
    for (const g of genres) {
      const label = categoryLabel(g.category);
      (m.get(label) ?? m.set(label, []).get(label)!).push(g);
    }
    return [...m.entries()]
      .map(([label, list]) => [
        label,
        list.sort((a, b) => (b.bookCount ?? -1) - (a.bookCount ?? -1)),
      ] as const)
      .sort((a, b) => b[1].length - a[1].length);
  }, [genres, categoryLabel]);

  /* ── 领域归属已并进流派集群与书专家团，不再单设「创作领域」分区 ── */

  const kw = q.trim().toLowerCase();
  const personaStageOf = (item: ComposerPersona) => String(item.evolution?.stage ?? "none");
  const shownPersonas = personas.items.filter(item => (personaStageTab === "all" || personaStageOf(item) === personaStageTab)
    && (!kw || `${item.name} ${item.summary}`.toLowerCase().includes(kw)));
  const shownAdvisors = skills.filter(s => isWritingAdvisor(s) && !personas.items.some(item => item.skillAssetIds.includes(s.assetId ?? ""))
    && (personaStageTab === "all" || personaStageTab === "1")
    && (!kw || [s.name, s.description, s.whenToUse, ...(s.triggers ?? [])].join(" ").toLowerCase().includes(kw)));

  /* ── 专家团按底层类型分两类：作品团（书）与平台工具团（内置流水线）── */
  const bookTeams = useMemo(() => teams.filter((t) => t.kind === "book"), [teams]);
  const platformTeams = useMemo(() => teams.filter((t) => t.kind === "builtin"), [teams]);


  const teamHit = (t: ExpertTeam) =>
    !kw || t.name.toLowerCase().includes(kw) || t.does.toLowerCase().includes(kw);
  const shownBookTeams = useMemo(() => bookTeams.filter(teamHit), [bookTeams, kw]);
  const shownPlatformTeams = useMemo(() => platformTeams.filter(teamHit), [platformTeams, kw]);

  const goSummon = useCallback((bookId?: string) => {
    const target = bookId || teamSummaries[0]?.bookId;
    navigate(target ? `/conversation/${encodeURIComponent(target)}` : "/create");
  }, [teamSummaries, navigate]);

  return (
    <div className="wb2">
      {/* ── 顶栏 ── */}
      <header className="wb2-top">
        <nav className="wb2-zones">
          <SegmentThumb />
          <button className={zone === "agents" ? "is-on" : ""} onClick={() => setZone("agents")}>
            <Users size={14} /> {t("agents.zone.agents")}
          </button>
          <button className={zone === "skills" ? "is-on" : ""} onClick={() => setZone("skills")}>
            <Wrench size={14} /> {t("agents.zone.skills")}
          </button>
          <button className={zone === "connectors" ? "is-on" : ""} onClick={() => setZone("connectors")}>
            <Plug size={14} /> {t("agents.zone.connectors")}
          </button>
        </nav>
        <div className="wb2-search">
          <Search size={14} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("agents.search_placeholder")} />
        </div>
      </header>

      <main className="wb2-body">
        {zone === "agents" ? (
          <>
            {/* 流派专家团：置顶卡片轨道。父层——一张卡 = 一个大类，卡里每行是一个
                流派集群：写法 + 这个分类下的所有书 + 这些书沉淀的智能体 */}
            <section className="wb2-scenes wb2-genres">
              <h2 className="wb2-h2">{t("agents.genre_groups")}</h2>
              <p className="wb2-lead">
                {t("agents.genre_groups_desc")}
              </p>
              <div className="wb2-gtrack">
                {genreGroups.map(([g, list]) => {
                  /* 卡背景 = 该类最大流派的真实封面；遮罩与文字颜色由 CSS 按主题组合 */
                  const bgCover = list.find((x) => x.coverUrl)?.coverUrl;
                  return (
                    <div
                      key={g} className="wb2-gcard"
                      style={bgCover ? { "--gcard-img": `url(${apiUrl(bgCover)})` } as React.CSSProperties : undefined}
                    >
                      <div className="wb2-gcard-h">
                        {g} <i>{list.length}</i>
                      </div>
                      <div className="wb2-gcard-list">
                        {list.map((genre) => {
                          const team = teamByGenreId.get(genre.id);
                          if (!team) return null;
                          const thumb = genre.coverUrl ? apiUrl(genre.coverUrl) : null;
                          return (
                            <button
                              key={genre.id} className="wb2-grow"
                              title={genre.summary ?? team.name}
                              onClick={() => setOpenGenre(team)}
                            >
                              {thumb
                                ? <img className="wb2-genre-item-a" src={thumb} alt="" loading="lazy" />
                                : <BookCover className="wb2-genre-item-a" title={genre.name} shape="square" bare alt="" />}
                              <span className="wb2-grow-n">{genre.name}</span>
                              {!summonAllowed && <MemberLockChip />}
                              {genre.bookCount !== undefined && (
                                <span className="wb2-grow-s">
                                  {t("agents.genre_stat", { books: genre.bookCount, agents: genre.agentCount ?? 0 })}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* 小说成员统一从作品专家团进入，不再跨书平铺。 */}
            <div className="wb2-subtabs">
              <SegmentThumb />
              <button className={view === "books" ? "is-on" : ""} onClick={() => setView("books")}>
                {t("agents.view.books")} <em>{bookTeams.length}</em>
              </button>
              <button className={view === "advisors" ? "is-on" : ""} onClick={() => setView("advisors")}>
                智能体
              </button>
              <button className={view === "agents" ? "is-on" : ""} onClick={() => setView("agents")}>
                自建分身
              </button>
              <button className={view === "platform" ? "is-on" : ""} onClick={() => setView("platform")}>
                {t("agents.view.platform")} <em>{platformTeams.length}</em>
              </button>
              {view === "agents" && (
                <Button variant="primary" size="sm" className="wb2-add-pos" onClick={() => navigate("/agents/new")}>
                  <Plus size={14} /> {t("agents.add_agent")}
                </Button>
              )}
            </div>

            {view === "advisors" ? <>
              <h2 className="wb2-h2">智能体</h2>
              <div className="wb2-subtabs" role="tablist" aria-label={`${DEFAULT_PERSONA_SEQUENCE.name}序列`}>
                {PERSONA_STAGE_TABS.map(([key, label]) => {
                  const count = key === "all"
                    ? personas.items.length + skills.filter(s => isWritingAdvisor(s) && !personas.items.some(item => item.skillAssetIds.includes(s.assetId ?? ""))).length
                    : key === "1"
                      ? personas.items.filter(item => personaStageOf(item) === "1").length + skills.filter(s => isWritingAdvisor(s) && !personas.items.some(item => item.skillAssetIds.includes(s.assetId ?? ""))).length
                      : personas.items.filter(item => personaStageOf(item) === key).length;
                  return <button key={key} role="tab" aria-selected={personaStageTab === key} className={personaStageTab === key ? "is-on" : ""} onClick={() => setPersonaStageTab(key)}>
                    {label} <em>{count}</em>
                  </button>;
                })}
              </div>
              {(skillsLoading || personas.loading) && <p role="status">正在读取智能体…</p>}
              {personas.error && <p role="alert">{personas.error}</p>}
              {skillsError && <p role="alert">智能体读取失败。<button onClick={loadSkills} disabled={skillsLoading}>重试</button></p>}
              {!skillsLoading && !personas.loading && !skillsError && !personas.error && !shownAdvisors.length && !shownPersonas.length && <p className="wb2-empty">{kw ? "没有匹配的智能体" : personaStageTab === "all" ? "暂无可用智能体" : "这个阶段还没有智能体"}</p>}
              {cloudUnavailable && <p role="status">云端资产暂时无法连接，可刷新重试；本地专家团仍可使用。</p>}
            <div className="wb2-grid">
                {shownPersonas.map(item => <button key={`${item.ref.kind}:${item.ref.id}`} className="wb2-card" disabled={item.disabled}
                  onClick={() => setOpenPersona(item)}>
                  <div className="wb2-card-h"><span className="wb2-avatar"><UserRound size={18} /></span><div className="wb2-card-id">
                    <div className="wb2-card-t">{item.name} · {item.bot?.stageLabel ?? personaStageLabel(item.evolution?.stage)}</div>
                    <div className="wb2-card-s">{item.bot ? item.bot.enabled ? "已启用" : "已就绪" : item.kind === "user" ? "我的智能体" : item.kind === "setting" ? "设定" : "人物画像"}</div>
                  </div></div><p className="wb2-card-d">{item.summary}</p>
                </button>)}
                {shownAdvisors.map(s => <button key={s.id} className="wb2-card" onClick={() => setOpenSkill(s)}>
                    <div className="wb2-card-h"><span className="wb2-avatar"><UserRound size={18} /></span><div className="wb2-card-id">
                      <div className="wb2-card-t">{s.name} · {personaStageLabel(1)}</div><div className="wb2-card-s">创作顾问</div>
                    </div></div><p className="wb2-card-d">{s.description || s.whenToUse}</p>
                  </button>)}
              </div>
            </> : view === "agents" ? (
              <>
                {myTemplates.length > 0 && (
                  <section className="wb2-skillgroup">
                    <div className="wb2-skillgroup-h">
                      <b>自建分身</b><span>自己创建的智能体，只有本人能编辑和删除</span>
                    </div>
                    <div className="wb2-grid">
                      {myTemplates.map((t) => (
                        <div key={t.id} className="wb2-card is-skill">
                          <div className="wb2-card-h">
                            <span className="wb2-avatar is-skill"><Users size={14} /></span>
                            <div className="wb2-card-id">
                              <div className="wb2-card-t">{t.zhName || t.name}</div>
                              <code className="wb2-card-s">{t.id}</code>
                            </div>
                          </div>
                          <p className="wb2-card-d">{t.keywords?.length ? t.keywords.join(" · ") : "自建分身"}</p>
                          <div className="wb2-card-ops">
                            <button className="wb2-op" title="编辑"
                              onClick={() => navigate(`/agents/new?id=${encodeURIComponent(t.id)}`)}>
                              <Pencil size={13} />
                            </button>
                            <button className="wb2-op is-danger" title="删除" onClick={() => void removeTemplate(t)}>
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                )}
                {!myTemplates.length && <p className="wb2-empty">{q.trim() ? "没有匹配的自建分身" : "还没有自建分身。小说人物与设定请进入所属作品专家团查看。"}</p>}
              </>
            ) : view === "books" && loading ? (
              <div className="wb2-load"><Loader2 size={20} className="spin" /> {t("agents.loading")}</div>
            ) : view === "books" && listError ? (
              <div className="wb2-empty" role="alert">专家团列表读取失败。<button onClick={() => setReload(n => n + 1)}>重试</button></div>
            ) : (
              <>
                <p className="wb2-lead">
                  {view === "books"
                    ? "每本书都有自己的专家团，汇集已有的人物与设定。可以召唤它们讨论剧情，也可以参考这些资料写续篇或外传。"
                    : "写书时，六位师傅协作完成稿件；拆书时，八位师傅帮你梳理剧情与设定。点开了解每位师傅的分工和成果。"}
                </p>
                <div className="wb2-grid">
                  {(view === "books" ? shownBookTeams : shownPlatformTeams).map((t) => (
                    <button key={t.id} className={`wb2-card is-team ${t.kind === "builtin" ? "is-builtin" : ""}`}
                      onClick={() => setOpenTeam(t)}>
                      <div className="wb2-card-h">
                        <span className="wb2-avatar is-team">{t.kind === "builtin" ? "◉" : "◈"}</span>
                        <div className="wb2-card-id">
                          <div className="wb2-card-t">
                            {t.name}
                            {t.kind === "builtin" && <span className="wb2-badge">内置</span>}
                          </div>
                          <div className="wb2-card-s">{t.tagline}</div>
                        </div>
                      </div>
                      <p className="wb2-card-d">{t.does}</p>
                      <div className="wb2-tags">
                        {t.tags.map((x) => <span key={x}>{x}</span>)}
                      </div>
                      <div className="wb2-members">
                        {t.members.slice(0, 6).map((m) => (
                          <span key={m.name} className="wb2-mini" title={m.name}>
                            {m.emoji ?? tierStyle(m.tier ?? "").icon}
                          </span>
                        ))}
                        {t.members.length > 6 && <span className="wb2-mini is-more">+{t.members.length - 6}</span>}
                      </div>
                    </button>
                  ))}
                  {(view === "books" ? shownBookTeams : shownPlatformTeams).length === 0 && (
                    <div className="wb2-empty">
                      {view === "books" ? "还没有作品专家团——写一本或拆一本书就有了" : "平台专家团加载中…"}
                    </div>
                  )}
                </div>
              </>
            )}
          </>
        ) : zone === "skills" ? (
          <>
            <div className="wb2-subtabs">
              <SegmentThumb />
              <button className={!skillMarket ? "is-on" : ""} onClick={() => setSkillMarket(false)}>
                <Wrench size={13} /> 我的技能 <em>{skills.filter(s => !isWritingAdvisor(s) && !isSourceTeam(s)).length}</em>
              </button>
              <button className={skillMarket ? "is-on" : ""} onClick={() => setSkillMarket(true)}>
                <Store size={13} /> 技能市场 <em>{storeSkills.filter(s => !isWritingAdvisor(s) && !isSourceTeam(s)).length}</em>
              </button>
              <Button variant="primary" size="sm" className="wb2-add-pos" onClick={() => setSkillModal("new")}>
                <Plus size={14} /> 新建技能
              </Button>
            </div>
            {skillErr && <div className="wb2-empty">技能提示：{skillErr}</div>}
            {!skillMarket ? (
              <>
                <h2 className="wb2-h2">我的技能 <em className="wb2-h2-n">{skills.filter(s => !isWritingAdvisor(s) && !isSourceTeam(s)).length}</em></h2>
                <p className="wb2-lead">
                  安装后会进入可用目录；在输入框点 <b>＋</b> 或输入 <code>/</code> 选用，任务需要时读取正文。
                  用户选定的方法会优先于同用途的默认方法；停用的技能保留安装但不参与。
                  {installed.length > 0 && <> 已安装 <b>{installed.length}</b> 个。</>}
                </p>
                {SKILL_GROUPS.map((g) => {
                  const list = skills.filter((s) =>
                    !isWritingAdvisor(s) && !isSourceTeam(s) && skillGroupOf(s).id === g.id && skillHit(s, kw));
                  if (list.length === 0) return null;
                  return (
                    <section key={g.id} className="wb2-skillgroup">
                      <div className="wb2-skillgroup-h">
                        <b>{g.label}</b><span>{g.hint}</span>
                      </div>
                      <div className="wb2-grid">
                        {list.map((s) => {
                          const on = skillInstalled(s);
                          // 停用中=订阅还在（s.enabled===false），开关要露出来好启回来；on 以安装钮为准。
                          const subscribed = on || s.enabled === false;
                          return (
                            <div key={s.assetId ?? s.id} className={`wb2-card is-skill${on ? " is-on" : ""}`}>
                              <button className="wb2-card-main" onClick={() => setOpenSkill(s)}>
                                <SkillCardFace skill={s} />
                              </button>
                              <div className="wb2-card-ops">
                                {subscribed && (
                                  <button
                                    className={`wb2-op${s.enabled === false ? "" : " is-on"}`}
                                    title={s.enabled === false ? "已停用：保留安装但不参与任务，点击启用" : "启用中：点击暂停使用"}
                                    aria-label={s.enabled === false ? `启用 ${s.name}` : `停用 ${s.name}`}
                                    onClick={() => void toggleSkillEnabled(s)}
                                  >
                                    {s.enabled === false ? "已停用" : "启用中"}
                                  </button>
                                )}
                                <button
                                  className={`wb2-install${on ? " is-on" : ""}`}
                                  title={on ? "已安装，点击卸载" : "安装到可用目录"}
                                  aria-label={on ? `卸载 ${s.name}` : `安装 ${s.name}`}
                                  onClick={() => void toggleSkillApi(s)}
                                >
                                  {on ? <Check size={14} /> : <Plus size={14} />}
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  );
                })}
              </>
            ) : (
              <>
                <div className="wb2-market-bar">
                  <div className="wb2-market-cats" role="group" aria-label="技能分类">
                    {[{ id: "all", label: "全部" }, ...MARKET_GROUPS].map(g => (
                      <button key={g.id} type="button" className="wb2-cat" data-selected={marketCategory === g.id} onClick={() => setMarketCategory(g.id)}>{g.label}</button>
                    ))}
                  </div>
                  <div className="wb2-market-sort" role="group" aria-label="市场排序">
                    {([["hot", "热门"], ["new", "最新"]] as const).map(([id, label]) => (
                      <button key={id} type="button" className="wb2-cat" data-selected={marketSort === id} onClick={() => setMarketSort(id)}>{label}</button>
                    ))}
                  </div>
                </div>
                <p className="wb2-lead">
                  全平台的技能都在这：安装人数标在卡上，热门榜按买家投票排。自己写的默认自用，
                  <b>编辑/删除</b>只有作者本人看得到；装了旧版会提示「可更新」。
                </p>
                <div className="wb2-grid">
                  {marketList(storeSkills, skills, marketCategory, marketSort, kw).map((entry) => {
                    const { s } = entry;
                    const on = skillInstalled(s);
                    const storeInfo = storeSkills.find((x) => x.assetId ? x.assetId === s.assetId : x.id === s.id);
                    const isMine = storeInfo?.isMine ?? s.isMine ?? false;
                    return (
                      <div key={s.assetId ?? s.id} className={`wb2-card is-skill${on ? " is-on" : ""}`}>
                        <button className="wb2-card-main" onClick={() => setOpenSkill(s)}>
                          <SkillCardFace skill={s} author={storeInfo?.creatorName} />
                          <div className="wb2-card-meta">
                            <span className="wb2-installs" title="累计安装人数（卸载不减）">
                              <Store size={11} /> {(storeInfo?.installs ?? s.installs ?? 0).toLocaleString()} 人安装
                            </span>
                            {entry.fresh && <span className="wb2-tag is-new">新</span>}
                            {entry.updatable && <span className="wb2-tag is-ok" title="市场版本比你安装的新，重新安装即更新">可更新</span>}
                            {on && !entry.updatable && <span className="wb2-tag is-ok">已安装</span>}
                            {isMine && <span className="wb2-tag is-lvl">我创建的</span>}
                          </div>
                        </button>
                        <div className="wb2-card-ops">
                          {isMine && (
                            <>
                              <button className="wb2-op" title="编辑"
                                onClick={() => { setSkillErr(""); void fetchSkill(s).then(info => setSkillModal(skillToForm(info))).catch(error => setSkillErr(error instanceof Error ? error.message : "技能读取失败，请重试")); }}>
                                <Pencil size={13} />
                              </button>
                              <button className="wb2-op is-danger" title="删除" onClick={() => void removeSkill(s)}>
                                <Trash2 size={13} />
                              </button>
                            </>
                          )}
                          <button
                            className={`wb2-install${on ? " is-on" : ""}`}
                            title={on ? "已安装，点击卸载" : "安装到可用目录"}
                            aria-label={on ? `卸载 ${s.name}` : `安装 ${s.name}`}
                            onClick={() => void toggleSkillApi(s)}
                          >
                            {on ? <Check size={14} /> : <Plus size={14} />}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                  {storeSkills.length === 0 && <div className="wb2-empty">市场还没有技能。</div>}
                </div>
              </>
            )}
          </>
        ) : (
          <>
            <h2 className="wb2-h2">连接器</h2>
            <p className="wb2-lead">
              把外部服务接进创作流程。
              <b>MCP 目前后端还没有实现</b>——这里如实标出来，不做假开关。
            </p>
            <div className="wb2-grid">
              {connectors.map((c) => (
                <div key={c.id} className={`wb2-card is-conn ${c.connected ? "is-on" : ""}`}>
                  <div className="wb2-card-h">
                    <span className={`wb2-avatar is-conn ${c.connected ? "is-on" : ""}`}>
                      {c.connected ? <CheckCircle2 size={14} /> : <Circle size={14} />}
                    </span>
                    <div className="wb2-card-id">
                      <div className="wb2-card-t">{c.name}</div>
                      <div className={`wb2-card-s ${c.connected ? "is-ok" : ""}`}>{c.status}</div>
                    </div>
                  </div>
                  <p className="wb2-card-d">{c.desc}</p>
                </div>
              ))}
            </div>
          </>
        )}
      </main>

      {/* ── 智能体目录详情（人物画像/设定/我的智能体） ── */}
      {openPersona && (
        <DetailModal onClose={() => setOpenPersona(null)}>
          <PersonaDetailCard item={openPersona}
            onSummon={() => {
              if (openPersona.bot) {
                if (!openPersona.bot.enabled) navigate("/settings/agent");
                else navigate("/agent", { state: { selectedBot: { id: openPersona.ref.id, name: openPersona.name, ownerId: readAuth()?.userId } } });
              } else navigate("/create", { state: { summonedCaps: [{ ...openPersona.ref, label: openPersona.name }] } });
            }} />
        </DetailModal>
      )}
      {/* ── 智能体详情 ── */}
      {openAgent && (
        <DetailModal onClose={() => setOpenAgent(null)}>
          <AgentDetail
            agent={openAgent}
            summonLocked={!summonAllowed && openAgentLocked}
            onSummon={() => {
              if (!summonAllowed && openAgentLocked) { setGenreGate(true); return; }
              // 名册卡带 uid：按 ID 引用进创作，后端以 PG 完整档案注入。
              if (openAgent.uid) {
                navigate("/create", { state: { summonedCaps: [{ kind: "book-agent", id: openAgent.uid, label: openAgent.name }] } });
                return;
              }
              goSummon(openAgent.graphId);
            }}
          />
        </DetailModal>
      )}
      {/* ── 技能详情 ── */}
      {openSkill && (
        <DetailModal onClose={() => setOpenSkill(null)}>
          <SkillDetail
            key={openSkill.assetId ?? openSkill.id}
            skill={openSkill}
            installed={skillInstalled(openSkill)}
            onToggle={() => void toggleSkillApi(openSkill)}
            onSummon={isWritingAdvisor(openSkill) ? () => navigate("/create", { state: { summonedSkillIds: [openSkill.id] } }) : undefined}
          />
        </DetailModal>
      )}
      {/* ── 技能新建/编辑（本人；含 .md 导入） ── */}
      {skillModal && (
        <SkillFormModal
          initial={skillModal === "new" ? undefined : skillModal}
          onClose={() => setSkillModal(null)}
          onSaved={refreshSkillData}
        />
      )}
      {/* ── 专家团详情（内置 / 书的专家团） ── */}
      {openTeam && !openAgent && (
        <DetailModal onClose={() => setOpenTeam(null)}>
          <TeamDetail
            key={openTeam.id}
            team={openTeam}
            onOpenAgent={(a) => { setOpenAgentLocked(false); setOpenAgent(a); }}
            onOpenStyle={setOpenSkill}
            onSummon={() => {
              // 作品专家团整团召唤：带 bookId 引用进创作首页，后端注入名册+取数指引。
              const bookId = openTeam.id.startsWith("book:") ? openTeam.id.slice(5) : undefined;
              if (bookId) {
                navigate("/create", { state: { summonedCaps: [{ kind: "book-team", id: bookId, label: openTeam.name }] } });
                return;
              }
              navigate("/create");
            }}
          />
        </DetailModal>
      )}
      {/* ── 流派专家团详情：父层集群——写法 + 名下书目 + 精选智能体，逐级钻取 ── */}
      {openGenre && (() => {
        const info = genres.find((g) => `genre:${g.id}` === openGenre.id);
        const skill = info && skills.find((s) => s.id === `genre-${info.id}`);
        return (
          <DetailModal onClose={() => setOpenGenre(null)}>
            <GenreTeamDetail
              team={openGenre}
              {...(info ? { genre: info } : {})}
              summonLocked={!summonAllowed}
              onSummon={() => {
                if (!summonAllowed) { setGenreGate(true); return; }
                const gid = openGenre.id.replace(/^genre:/, "");
                const genreName = info?.name ?? openGenre.tags[0] ?? openGenre.name.replace("专家团", "");
                // 召唤 = 把这个流派专家团以引用（capabilityRef）直接带进创作首页的
                // 输入框编队——落地就能开写，不再只是高亮一张卡片。
                navigate("/create", {
                  state: { summonedCaps: [{ kind: "genre", id: gid }], genre: genreName },
                });
              }}
              onOpenBook={(bookId) => {
                const t = teams.find((x) => x.id === `book:${bookId}`);
                setOpenGenre(null);
                // 这本书的智能体没进当前列表（或没沉淀）时，退到召唤它的对话页。
                if (t) setOpenTeam(t);
                else goSummon(bookId);
              }}
              onOpenAgent={(a) => { setOpenGenre(null); setOpenAgentLocked(!summonAllowed); setOpenAgent(a); }}
              {...(skill ? {
                onOpenSkill: () => { setOpenGenre(null); setZone("skills"); setOpenSkill(skill); },
              } : {})}
            />
          </DetailModal>
        );
      })()}
      {genreGate && (
        <FeatureGateModal
          title="专家团是会员功能"
          description="流派与拆书专家团的召唤是会员权益：开通后可整团带进创作、与角色卡对话。自己书长出来的专家团不受限。"
          onClose={() => setGenreGate(false)}
        />
      )}
    </div>
  );
}

/* ── 弹层壳与流派团详情抽到 components/GenreTeamDetail.tsx（创作首页共用） ── */

/**
 * 智能体目录详情卡：目录行是瘦身版（名称/简介/阶段），点开后按资产 ID 读全量
 * 画像正文（ARCHETYPE/SETTING）。用户化身没有资产包，直接用目录数据渲染。
 */
function PersonaDetailCard({ item, onSummon }: { item: ComposerPersona; onSummon: () => void }) {
  // ref.id 三种形态：user-agent:<uid> / persona:<assetId> / template-resource:<assetId>:<version>。
  // 资产身份一律取第一段数字；只有用户化身（无资产包）不走详情接口。
  const assetId = item.ref.kind === "user-agent" ? null
    : item.ref.kind === "persona" ? item.ref.id.replace(/^persona:/, "")
    : item.ref.kind === "template-resource" ? (/^template-resource:([1-9]\d{0,18})(?::[1-9]\d*)?$/.exec(item.ref.id)?.[1] ?? null)
    : null;
  const isUserAgent = item.ref.kind === "user-agent";
  const [detail, setDetail] = useState<PersonaDetail | null>(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (isUserAgent || !assetId) return;
    let alive = true; setError(false);
    void fetchPersonaDetail(assetId).then(d => { if (alive) setDetail(d); })
      .catch(() => { if (alive) setError(true); });
    return () => { alive = false; };
  }, [assetId, isUserAgent, retry]);
  const kindLabel = item.kind === "user" ? "我的智能体" : item.kind === "setting" ? "设定" : "人物画像";
  const stage = detail?.evolution.stage ?? item.evolution?.stage ?? null;
  const name = detail?.name ?? item.name;
  const summary = detail?.summary ?? item.summary;
  const missing = item.evolution?.missing ?? [];
  const files = detail?.files ?? [];
  const docFiles = files.filter(f => f.path.endsWith(".md"));
  const resourceJson = files.find(f => f.path === "template-resource.json");
  const resourceTags: string[] = (() => {
    if (!resourceJson) return [];
    try { const parsed = JSON.parse(resourceJson.content) as { tags?: unknown }; return Array.isArray(parsed.tags) ? parsed.tags.filter((t): t is string => typeof t === "string") : []; }
    catch { return []; }
  })();
  // 请求成功但资产包里没有画像正文（顾问/绑定技能形态）：明确空态，不留在加载文案。
  const loadedNoBody = Boolean(detail) && docFiles.length === 0;
  return <>
    <div className="wb2-md-h">
      <span className="wb2-avatar is-lg"><UserRound size={22} /></span>
      <div>
        <h2>{name} · {item.bot?.stageLabel ?? personaStageLabel(stage)}</h2>
        <div className="wb2-md-from">{kindLabel}{detail?.tags?.length ? ` · ${detail.tags.join(" · ")}` : ""}</div>
      </div>
    </div>
    <div className="wb2-md-tags">
      <span className="wb2-tag">{item.bot?.stageLabel ?? personaStageLabel(stage)}</span>
      <span className="wb2-tag is-lvl">{kindLabel}</span>
      {(detail?.skillAssetIds?.length ?? item.skillAssetIds.length) > 0 && <span className="wb2-tag">绑定技能 {detail?.skillAssetIds?.length ?? item.skillAssetIds.length}</span>}
      {resourceTags.map(t => <span key={t} className="wb2-tag">{t}</span>)}
    </div>
    <p className="wb2-card-d">{summary}</p>
    {missing.length > 0 && <p role="status" className="wb2-lead">待补齐：{missing.join("；")}</p>}
    {error && <p role="alert">画像正文读取失败。<button onClick={() => setRetry(n => n + 1)}>重试</button></p>}
    {isUserAgent && <p className="wb2-lead">这是你的个人智能体：跨书累积记忆与技能，手写画像不会被进化改写。</p>}
    {!isUserAgent && !detail && !error && <p role="status">正在读取画像正文…</p>}
    {loadedNoBody && <p role="status" className="wb2-lead">这个智能体以「绑定技能」方式工作：画像正文由绑定的方法包按需提供，这里展示它的公开档案卡。</p>}
    {docFiles.map(f => <section key={f.path} className="wb2-skillgroup">
      <div className="wb2-skillgroup-h"><b>{f.path.replace(/\.md$/, "").replace(/-/g, " ")}</b></div>
      <AgentMarkdown text={f.content} />
    </section>)}
    <div className="wb2-md-actions">
      <Button variant="primary" onClick={onSummon}>{item.bot ? item.bot.enabled ? "开始会话" : "前往启用" : "召唤进创作"}</Button>
    </div>
  </>;
}

function AgentDetail({ agent, onSummon, summonLocked }: { agent: GraphAgent; onSummon: () => void; /** 未开会员且智能体来自流派/拆书团：召唤挂锁。 */ summonLocked?: boolean }) {
  /*
   * 名册列表是 card 瘦身版（不带目标/冲突/能力这些画像长文）。点开详情时
   * 按 uid 把全量画像补齐——列表不为详情买单，详情只为点开的这一张买单。
   */
  const [profile, setProfile] = useState<GraphAgent>(agent);
  const uid = agent.uid;
  const [profileLoading, setProfileLoading] = useState(Boolean(uid));
  const [profileError, setProfileError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    setProfile(agent);
    if (!uid) return;
    let alive = true; setProfileLoading(true); setProfileError(false);
    void fetchAgentProfile(uid).then((detail) => {
      if (alive) setProfile(detail);
    }).catch(() => { if (alive) setProfileError(true); })
      .finally(() => { if (alive) setProfileLoading(false); });
    return () => { alive = false; };
  }, [uid, agent, retry]);
  const st = agentTypeOf(profile.agentType || profile.tier);
  const lv = tierLabel(profile.tier);
  const weight = profile.plotWeight || st.weight;
  const facets: Array<[string, string]> = [
    ["目标", profile.goal], ["冲突", profile.conflict], ["能力", profile.abilities],
    ["关系", profile.relationships], ["成长", profile.growth], ["外貌", profile.appearance],
  ].filter((f): f is [string, string] => Boolean(f[1]?.trim()));

  return (
    <>
      <div className="wb2-md-h">
        <span className={`wb2-avatar is-lg is-${st.tone}`}>{st.icon}</span>
        <div>
          <h2>{profile.name}</h2>
          <div className="wb2-md-from">沉淀自《{profile.graphId}》</div>
        </div>
      </div>
      {/* 分类标签组：分类 / 层级 / 剧情权重 / 流派 —— 四个维度各自独立 */}
      <div className="wb2-md-tags">
        <span className={`wb2-tag is-${st.tone}`}>{st.emoji} {st.label}</span>
        {lv && <span className="wb2-tag is-lvl">{lv}智能体</span>}
        {weight > 0 && <span className="wb2-tag is-w">剧情权重 {weight}</span>}
        {(profile.flowTags ?? []).slice(0, 6).map((t) => (
          <span key={t} className="wb2-tag is-flow">{t}</span>
        ))}
      </div>
      {/* 分类不是标签，是行为口径：它在推演里怎么动 */}
      <div className="wb2-md-behavior">推演中的行为：{st.behavior}</div>
      <button className="wb2-summon" onClick={onSummon}>
        <Zap size={14} /> 召唤智能体
        {summonLocked && <MemberLockChip />}
      </button>
      <p className="wb2-md-bio">{profile.bio || profile.persona || "这个智能体的画像还没填全。"}</p>
      {profileLoading ? <p role="status">正在读取档案…</p> : profileError ? <p role="alert">档案读取失败。<button onClick={() => setRetry(n => n + 1)}>重试</button></p> : facets.length > 0 ? (
        <dl className="wb2-md-facets">
          {facets.map(([k, v]) => (<div key={k}><dt>{k}</dt><dd>{v}</dd></div>))}
        </dl>
      ) : (
        <div className="wb2-md-thin">
          天衍生成时只填了人设，目标/冲突/能力等字段是空的 —— 召唤它能提供的信息有限。
        </div>
      )}
      {!profileLoading && <AgentRealmSection realm={profile.realm} />}
      {!profileLoading && <AgentLineageSection lineage={profile.lineage} />}
      {!profileLoading && <AgentJourneySection journey={profile.journey} />}
    </>
  );
}

/** 当前境界：境界天梯上爬到哪一级、历次突破（每章正文落盘后自动识别）。 */
function AgentRealmSection({ realm }: { realm?: AgentRealm }) {
  if (!realm) return null;
  return (
    <>
      <div className="wb2-md-sec">当前境界</div>
      <div className="wb2-md-tags">
        <span className="wb2-tag is-lvl">{realm.ladder} · {realm.current}</span>
        <span className="wb2-tag">第 {realm.sinceChapter} 章起</span>
      </div>
      {realm.history.length > 1 && (
        <>{[...realm.history].reverse().map((entry) => (
          <p key={`${entry.tier}:${entry.chapter}`} className="wb2-md-bio">
            <strong>第 {entry.chapter} 章 · {entry.tier}</strong>
            <br />{entry.evidence}
          </p>
        ))}</>
      )}
    </>
  );
}

const REMIX_MODE_LABELS: Readonly<Record<string, string>> = { fanfic: "同人", sequel: "续作", remold: "魔改", mixed: "融合", fresh: "原创" };

/**
 * 分身关系：母本卡是主身，信息不动；每本二创书在它下面长一个分身，各自成长。
 * 同一张母本卡可以被很多本书二创，就是很多条分支。
 */
function AgentLineageSection({ lineage }: { lineage?: AgentLineage }) {
  if (!lineage) return null;
  const { branchOf, branches } = lineage;
  return (
    <>
      <div className="wb2-md-sec">分身关系</div>
      {branchOf && (
        <p className="wb2-md-bio">
          分身自《{branchOf.fromTitle || branchOf.fromBook}》的「{branchOf.fromName}」
          （{REMIX_MODE_LABELS[branchOf.mode] ?? branchOf.mode}）。母本里的原卡保持不变，这张卡在本书里单独成长。
        </p>
      )}
      {branches.length > 0 && <>
        <p className="wb2-md-bio">已在 {new Set(branches.map((b) => b.bookId)).size} 本二创书里长出分身：</p>
        <div className="wb2-md-tags">
          {branches.map((b) => (
            <span key={b.uid} className="wb2-tag is-flow">{b.name} · {REMIX_MODE_LABELS[b.mode] ?? b.mode}</span>
          ))}
        </div>
      </>}
    </>
  );
}

/**
 * 成长轨迹：智能体在历次推演里长出来的东西。召唤、仿真、写正文都会带上这些，
 * 这里让作者看得见它是怎么长成现在这样的（docs/agents-and-teams.md 第四节）。
 */
function AgentJourneySection({ journey }: { journey?: AgentJourney }) {
  if (!journey) {
    return (
      <>
        <div className="wb2-md-sec">成长轨迹</div>
        <p className="wb2-md-bio">还没参与过推演。它进过一场仿真之后，经历、手段和吃过的亏会沉淀在这里，下次出场时带着走。</p>
      </>
    );
  }
  const lists: Array<[string, ReadonlyArray<string>]> = [
    ["吃过的亏（已证伪，不会再试）", journey.fails],
    ["确认过的事", journey.facts],
    ["最近的经历", journey.experiences],
    ["私下往来", journey.relations],
  ];
  return (
    <>
      <div className="wb2-md-sec">成长轨迹</div>
      <div className="wb2-md-tags">
        <span className="wb2-tag">历经 {journey.runs} 场推演</span>
        <span className="wb2-tag">出手 {journey.activeRuns} 场</span>
        {journey.evolutions.length > 0 && <span className="wb2-tag is-lvl">画像改写 {journey.evolutions.length} 次</span>}
      </div>
      {journey.skills.length > 0 && <>
        <div className="wb2-md-sec">{journey.skillSource === "llm" ? "手段（大模型从经历中提炼）" : "行为倾向（多场统计，进化后由大模型提炼成手段）"}</div>
        {journey.skills.map((skill) => (
          <p key={`${skill.situation}:${skill.tactic}`} className="wb2-md-bio">
            <strong>{skill.situation}</strong> → {skill.tactic}
            {skill.evidence && <><br /><span className="wb2-md-from">依据：{skill.evidence}</span></>}
          </p>
        ))}
      </>}
      {lists.filter(([, items]) => items.length > 0).map(([title, items]) => (
        <div key={title}>
          <div className="wb2-md-sec">{title}</div>
          <dl className="wb2-md-facets">
            {items.map((item) => <div key={item}><dd>{item}</dd></div>)}
          </dl>
        </div>
      ))}
      {journey.evolutions.length > 0 && <>
        <div className="wb2-md-sec">画像改写记录</div>
        {journey.evolutions.map((entry) => (
          <p key={entry.at} className="wb2-md-bio">
            <strong>第 {entry.runs} 场后 · {entry.at.slice(0, 10)}</strong>
            <br />{entry.changes || "按历次推演改写画像"}
          </p>
        ))}
      </>}
    </>
  );
}

function TeamDetail({ team: summary, onSummon, onOpenAgent, onOpenStyle }: { team: ExpertTeam; onSummon: () => void; onOpenAgent?: (agent: GraphAgent) => void; onOpenStyle?: (skill: SkillInfo) => void }) {
  const [showPrompt, setShowPrompt] = useState(false);
  const [memberKind, setMemberKind] = useState("all");
  const [roster, setRoster] = useState<ReadonlyArray<GraphAgent> | null>(null);
  const [rosterError, setRosterError] = useState(false);
  const [rosterLoading, setRosterLoading] = useState(false);
  const [rosterMore, setRosterMore] = useState(false);
  const [retry, setRetry] = useState(0);
  /* 这本书拆出的文风资产（style-<书slug>）：专家团里直接能看到、能拿走挂到别的书。 */
  const [bookStyle, setBookStyle] = useState<StyleAssetItem | null>(null);
  /*
   * 名册列表是 card 瘦身版，「完整设定」要展示的画像长文不在卡里。
   * 展开时只补已加载成员的设定，后续随成员分页补齐。
   */
  const [fullRoster, setFullRoster] = useState<ReadonlyArray<GraphAgent> | null>(null);
  const [fullLoading, setFullLoading] = useState(false);
  const [fullError, setFullError] = useState(false);
  const [fullRetry, setFullRetry] = useState(0);
  const bookGraphId = summary.kind === "book" ? summary.id.replace(/^book:/, "") : null;
  useEffect(() => {
    if (!bookGraphId) { setBookStyle(null); return; }
    let alive = true;
    void fetchStyleAssets().then(items => {
      if (alive) setBookStyle(items.find(item => item.slug === `style-${bookGraphId}`) ?? null);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [bookGraphId]);
  useEffect(() => {
    if (!bookGraphId) return;
    let alive = true; setRosterError(false); setRosterLoading(true);
    void fetchAgentCards(bookGraphId).then(list => { if (alive) { setRoster(list); setRosterMore(list.length === 100); } })
      .catch(() => { if (alive) setRosterError(true); })
      .finally(() => { if (alive) setRosterLoading(false); });
    return () => { alive = false; };
  }, [bookGraphId, retry]);
  const team = bookGraphId && roster ? { ...bookTeamOf(bookGraphId, summary.domain ?? bookGraphId, roster), tagline: summary.tagline } : summary;
  const loadMoreMembers = () => {
    if (!bookGraphId || !roster) return;
    setRosterLoading(true); setRosterError(false);
    void fetchAgentCards(bookGraphId, roster.length).then(list => {
      setRoster(prev => [...(prev ?? []), ...list]); setRosterMore(list.length === 100);
    }).catch(() => setRosterError(true)).finally(() => setRosterLoading(false));
  };
  useEffect(() => {
    if (!showPrompt || !bookGraphId || (fullRoster?.length ?? 0) >= (roster?.length ?? 0)) return;
    let alive = true;
    setFullLoading(true); setFullError(false);
    void fetchTeamProfiles(bookGraphId, fullRoster?.length ?? 0).then((list) => {
      if (alive) setFullRoster(prev => [...(prev ?? []), ...list]);
    }).catch(() => { if (alive) setFullError(true); })
      .finally(() => { if (alive) setFullLoading(false); });
    return () => { alive = false; };
  }, [showPrompt, bookGraphId, fullRoster?.length, roster?.length, fullRetry]);
  const sourceAgents = team.kind === "book" && fullRoster && fullRoster.length > 0
    ? fullRoster
    : team.sourceAgents;
  const memberKinds = [...new Set((roster ?? []).map(agent => agentKindLabel(agent.kind)))];
  const shownRoster = roster?.filter(agent => memberKind === "all" || agentKindLabel(agent.kind) === memberKind);
  return (
    <>
      <div className="wb2-md-h">
        <span className="wb2-avatar is-lg is-team">{team.kind === "builtin" ? "◉" : "◈"}</span>
        <div>
          <h2>{team.name}{team.kind === "builtin" && <span className="wb2-badge">内置</span>}</h2>
          <div className="wb2-md-from">{team.tagline}</div>
        </div>
      </div>
      <button className="wb2-summon" onClick={onSummon}>
        <Zap size={14} /> {team.kind === "book" ? "选用专家团" : "进入流程"}
      </button>

      <div className="wb2-md-sec">这支团能干什么</div>
      <p className="wb2-md-bio">{team.does}</p>

      {team.kind === "book" && (
        <>
          <div className="wb2-md-sec">本书文风</div>
          {bookStyle ? (
            <div className="wb2-md-body">
              <button className="wb2-md-toggle" onClick={() => onOpenStyle?.({
                id: bookStyle.slug, name: bookStyle.title,
                description: bookStyle.summary, whenToUse: bookStyle.summary, subtype: "style",
              })}>
                {bookStyle.title} · 点击查看与挂载
              </button>
              <p className="wb2-md-bio" style={{ marginTop: 6 }}>{bookStyle.summary}</p>
            </div>
          ) : <p className="wb2-md-bio">这本书还没有文风资产；重拆或在工作台「蒸馏风格」可生成。</p>}
        </>
      )}

      <div className="wb2-md-sec">{team.kind === "book" ? "成员分类" : "擅长的工作"}</div>
      <div className="wb2-md-tags">
        {team.tags.map(tag => <span key={tag} className="wb2-tag">{tag}</span>)}
      </div>
      {team.kind === "book" && <>
        <div className="wb2-md-sec">设定标签</div>
        {team.settingTags?.length ? <div className="wb2-md-tags">
          {team.settingTags.map(tag => <span key={tag} className="wb2-tag is-flow">{tag}</span>)}
        </div> : <p className="wb2-md-bio">这本书暂未整理设定标签。</p>}
      </>}

      <div className="wb2-md-sec">可以直接问</div>
      <div className="wb2-md-prompts">
        {team.prompts.map((p) => <div key={p} className="wb2-md-prompt">「{p}」</div>)}
      </div>

      {/* 展示已保存的设定内容，不把档案预览冒充实际系统提示词。 */}
      {team.kind === "book" && sourceAgents && sourceAgents.length > 0 && (
        <>
          <div className="wb2-md-sec">团队设定与成员档案</div>
          <div className="wb2-md-body">
            <button className="wb2-md-toggle" onClick={() => setShowPrompt((v) => !v)}>
              {showPrompt ? "收起" : "查看"} 完整设定 · 已加载 {sourceAgents.length} 个智能体
            </button>
            {showPrompt && (
              <div>{fullRoster?.map(agent => <details key={agent.uid ?? agent.name}>
                <summary>{agent.name} · {agentTypeOf(agent.agentType).label}</summary>
                <dl className="wb2-md-facets">
                  {[["简介", agent.bio], ["性格", agent.persona], ["外貌", agent.appearance], ["目标", agent.goal],
                    ["冲突", agent.conflict], ["能力", agent.abilities], ["关系", agent.relationships],
                    ["成长", agent.growth], ["行动方式", agent.behavior]].filter(([, value]) => value?.trim()).map(([label, value]) =>
                    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
                </dl>
              </details>)}
                {fullLoading && <p role="status">正在读取设定…</p>}
                {fullError && <p role="alert">设定读取失败。<button onClick={() => setFullRetry(n => n + 1)}>重试</button></p>}
              </div>
            )}
          </div>
        </>
      )}

      <div className="wb2-md-sec">
        <Users size={12} /> 团队成员{bookGraphId ? " · 已加载" : ""} <em>{team.members.length}</em>
      </div>
      {bookGraphId && !roster && !rosterError && <p role="status">正在读取成员…</p>}
      {rosterError && <p role="alert">成员读取失败。<button onClick={roster ? loadMoreMembers : () => setRetry(n => n + 1)} disabled={rosterLoading}>重试</button></p>}
      {bookGraphId && roster && <div className="wb2-chips" aria-label="已加载成员分类">
        <button className={memberKind === "all" ? "is-on" : ""} onClick={() => setMemberKind("all")}>全部资料</button>
        {memberKinds.map(kind => <button key={kind} className={memberKind === kind ? "is-on" : ""} onClick={() => setMemberKind(kind)}>{kind}</button>)}
      </div>}
      {/* 书的专家团：成员可以点开看档案、成长轨迹、当前境界、分身关系。 */}
      {team.kind === "book" && roster && onOpenAgent ? (
        <div className="wb2-md-members">
          {shownRoster!.map((agent) => {
            const st = agentTypeOf(agent.agentType || agent.tier);
            const growth = [agent.growthRuns ? `历经 ${agent.growthRuns} 场推演` : "", agent.currentRealm ?? ""].filter(Boolean).join(" · ");
            return (
              <button key={agent.uid ?? agent.name} className="wb2-md-member is-link" onClick={() => onOpenAgent(agent)}>
                <span className="wb2-mini">{st.icon}</span>
                <div>
                  <div className="wb2-md-mname">{agent.name}<em>{agentKindLabel(agent.kind)} · {st.label}</em></div>
                  {growth && <div className="wb2-md-mbio"><strong>{growth}</strong></div>}
                  {(agent.bio || agent.persona) && <div className="wb2-md-mbio">{agent.bio || agent.persona}</div>}
                </div>
              </button>
            );
          })}
        </div>
      ) : (
      <div className="wb2-md-members">
        {team.members.map((m, i) => (
          <div key={`${m.name}-${i}`} className="wb2-md-member">
            <span className="wb2-mini">{m.emoji ?? tierStyle(m.tier ?? "").icon}</span>
            <div>
              <div className="wb2-md-mname">
                {m.name}
                <em>{m.role}</em>
                {team.kind === "builtin" && team.leadTag !== false && i === 0 && <span className="wb2-lead-tag">主理人</span>}
              </div>
              {m.bio && <div className="wb2-md-mbio">{m.bio}</div>}
              {m.delivers && <div className="wb2-md-mbio"><strong>你会得到：</strong>{m.delivers}</div>}
              {Boolean(m.tags?.length) && <div className="wb2-md-tags">{m.tags!.map(tag => <span key={tag} className="wb2-tag is-flow">{tag}</span>)}</div>}
            </div>
          </div>
        ))}
      </div>
      )}
      {bookGraphId && rosterMore && !rosterError && <Button onClick={loadMoreMembers} disabled={rosterLoading}>{rosterLoading ? "正在读取成员…" : "加载更多成员"}</Button>}
    </>
  );
}
