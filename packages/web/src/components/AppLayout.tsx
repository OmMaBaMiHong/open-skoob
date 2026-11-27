/**
 * 全局共享布局（V2）。
 *
 * - 所有页面共用的 sticky 顶栏：品牌、主导航、账户菜单、最近会话。
 * - 账户区已登录 = 头像/用户名下拉（账号与会员、主题切换、退出登录）；
 *   未登录可从账户菜单登录，走 OAuth 授权。
 * - 移动端 ≤768px 主导航走底栏，账户菜单仍在顶部。
 * - 网页剧场保留返回首页按钮；客户端剧场沿用共享侧栏。
 */
import { useEffect, useId, useRef, useState } from "react";
import { SegmentThumb } from "./ui/SegmentThumb";
import { ClientLoginGate } from "./ClientLoginGate";
import { useDesktopUpdater } from "../hooks/use-desktop-updater";
import { NavLink, Link, Outlet, useLocation, useNavigate } from "react-router-dom";
import { User, Crown, LogOut, ArrowLeft, Globe,
  PenLine, Library, Users, Network,
  SlidersHorizontal, FileText, Wallet, UserRound, ChevronDown } from "lucide-react";
import "../styles/covers.css";
import "../styles/workspace-shell.css";
import { UiShellContext, resolveUiShell, uiShellHref } from "../lib/ui-shell";
import { ThemeSelect } from "./ThemeSelect";
import { SkoobLogo } from "../components/SkoobLogo";
import { HeaderSocialLinks, HeaderSocialIcon } from "./HeaderSocial";
import { Button } from "./ui/Button";
import { RecentAgentSessions, RecentAgentSessionsTrigger } from "./agent/RecentAgentSessions";
import { NotificationBell } from "./NotificationBell";
import { AnnouncementBar } from "./AnnouncementBar";
import { RewardAnnouncement } from "./RewardAnnouncement";
import { useMembership } from "../hooks/use-membership";
import { logout, startOAuthLogin } from "../lib/account";
import { useI18n } from "../i18n";
import { HOME_NAVIGATION_EVENT } from "../hooks/use-oauth-draft";

// 桌面与手机共用任务顺序；拆书入口收进「创作」（拆书入库芯片），个人成果走书库。
const NAV_ITEMS = [
  { to: "/create", key: "nav.create", Icon: PenLine },
  { to: "/deai", key: "nav.detect", Icon: FileText },
  { to: "/agents", key: "nav.agents", Icon: Users },
  { to: "/knowledge-graph", key: "nav.graph", Icon: Network },
  { to: "/library", key: "nav.library", Icon: Library },
] as const;

function navActive(to: string, pathname: string, search: string) {
  if (to.startsWith("/create")) return pathname === "/create";
  if (to === "/library" && pathname.startsWith("/deconstruction")) return true;
  return pathname === to || pathname.startsWith(`${to}/`);
}

/**
 * 底部导航栏。只在窄屏出现（CSS 控制），并且**只在闸内的主页面**上。
 *
 * 工作台、剧场、影游播放这类沉浸页不显示：它们自己占满整屏、底部还有自己的
 * 操作条，再压一条导航就把内容挤没了。
 */
function BottomNav() {
  const { t } = useI18n();
  const { pathname, search } = useLocation();
  const ref = useRef<HTMLElement | null>(null);

  /*
   * 把底栏的**实际高度**写进 CSS 变量，页面据此留出下边距。
   *
   * 原来是 `padding-bottom: calc(49px + …)` —— 把底栏高度抄了一份当常量。
   * 顶栏那边已经犯过同样的错（写死 top: 57px），字号一改、多一行文字，
   * 内容就会被底栏压住或者多出一条空白，而这种偏差在桌面上永远看不见。
   *
   * 底栏不显示时（沉浸页）要归零，否则页面底部会白留一块。
   */
  useEffect(() => {
    const el = ref.current;
    const root = document.documentElement;
    if (!el) {
      root.style.setProperty("--app-tabbar-h", "0px");
      return;
    }
    const apply = () => root.style.setProperty("--app-tabbar-h", `${el.offsetHeight}px`);
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(el);
    return () => {
      observer.disconnect();
      root.style.setProperty("--app-tabbar-h", "0px");
    };
    // 依赖 pathname：沉浸页不渲染底栏，这时要把变量归零。
  }, [pathname]);

  // 沉浸页不挂底栏。前缀匹配，子路由一并算上。
  const IMMERSIVE = ["/workbench", "/conversation", "/auto", "/film/"];
  if (pathname === "/agent" || pathname.startsWith("/agent/") || IMMERSIVE.some((p) => pathname === p || pathname.startsWith(`${p}/`) || pathname.startsWith(p))) {
    return null;
  }

  return (
    <nav className="app-tabbar" ref={ref} aria-label={t("layout.main_navigation")}>
      {NAV_ITEMS.map(({ to, key, Icon }) => (
        <Link
          key={to}
          to={uiShellHref(to, search)}
          aria-current={navActive(to, pathname, search) ? "page" : undefined}
          className={`app-tab${navActive(to, pathname, search) ? " is-active" : ""}`}
        >
          <Icon size={19} />
          <span>{t(key === "nav.agents" ? "agents.title" : key)}</span>
        </Link>
      ))}
    </nav>
  );
}

const LANGUAGE_OPTIONS = [{ value: "zh", code: "CN", label: "中文" }, { value: "en", code: "EN", label: "English" }] as const;

function LanguageSelect({ variant = "header" }: { variant?: "header" | "compact" | "menu" }) {
  const { locale, setLocale } = useI18n();
  const compact = variant === "compact";
  const current = LANGUAGE_OPTIONS.find(option => option.value === locale)!;
  const ref = useRef<HTMLDetailsElement>(null);
  const id = useId();
  useEffect(() => {
    const onClick = (event: MouseEvent) => { if (ref.current && !ref.current.contains(event.target as Node)) ref.current.open = false; };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && ref.current?.open) { ref.current.open = false; ref.current.querySelector("summary")?.focus(); }
    };
    document.addEventListener("click", onClick);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("click", onClick); document.removeEventListener("keydown", onKey); };
  }, []);
  return <details className="app-lang" ref={ref}>
    <summary role="button" aria-label="语言 / Language" aria-controls={id} className={variant === "menu" ? "app-dropdown-item app-menu-language" : `app-header-language${compact ? " app-header-language--compact" : ""}`}>
      {!compact && <Globe size={variant === "menu" ? 14 : 15} aria-hidden="true" />}
      <span>{compact || current.value !== "zh" ? current.code : current.label}</span><ChevronDown size={12} aria-hidden="true" />
    </summary>
    <div id={id} className="app-menu app-language-menu" aria-label="语言 / Language">
      {LANGUAGE_OPTIONS.map(option => <button key={option.value} className="app-dropdown-item" aria-pressed={locale === option.value} onClick={() => {
        setLocale(option.value); if (ref.current) { ref.current.open = false; ref.current.querySelector("summary")?.focus(); }
      }}><span>{option.code}</span><span>{option.label}</span></button>)}
    </div>
  </details>;
}

function UserAvatar({ user, member = false }: { user: { username?: string; email?: string } | null; member?: boolean }) {
  const name = user?.username ?? user?.email;
  return (
    <span className="app-avatar" title={name}>
      <img src="/brand/avatar-fire-spirit.png" alt="" width={32} height={32} />
      {member && <span className="app-member-crown" aria-hidden="true"><img src="/brand/member-crown.svg" alt="" width={28} height={20} /></span>}
    </span>
  );
}

function AccountDropdown({ menuId = "account-menu", crown = false }: { menuId?: string; crown?: boolean }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { search } = useLocation();
  const membership = useMembership();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setOpen(false); ref.current?.querySelector<HTMLButtonElement>(".app-account-trigger")?.focus(); }
    };
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("click", onClick);
    };
  }, [open]);

  const handleLogout = async () => {
    setOpen(false);
    await logout().catch(() => { window.alert("本机已退出，但中转站未确认会话撤销。请稍后到官网账户页检查登录会话。"); });
    await membership.refresh();
    navigate("/create");
  };

  if (membership.loading && !crown) {
    return <span className="app-user-loading">…</span>;
  }

  const displayName = membership.user?.username?.trim() || membership.user?.email?.trim() || t(membership.loading ? "common.loading" : "layout.guest");
  const contact = membership.user?.email ?? "";
  const planBadge = membership.isMember ? (membership.plan ?? t("layout.member")) : "FREE";

  return (
    <div className="app-account" ref={ref}>
      <button
        className="app-account-trigger"
        aria-label={t("layout.account_menu")}
        aria-controls={menuId}
        aria-expanded={open}
        aria-busy={membership.loading || undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <UserAvatar user={membership.user} member={crown && membership.isMember} />
        <span className="app-account-name">{displayName}</span>
        {membership.isMember && !crown && <Crown size={13} className="app-crown" />}
        {menuId === "workspace-account-menu" && <ChevronDown size={17} className="workspace-account-chevron" />}
      </button>
      {open && (
        <div id={menuId} className="app-menu" aria-label={t("layout.account_menu")}>
          {/* 身份区：头像 + 账号 + 等级徽章 */}
          <div className="app-menu-head">
            <UserAvatar user={membership.user} member={crown && membership.isMember} />
            <div className="app-menu-id">
              <span className="app-menu-name">
                {displayName}
                {!membership.loading && <span className={`app-menu-badge${membership.isMember ? " is-member" : ""}`}>{planBadge}</span>}
              </span>
              {contact && <span className="app-menu-mail">{contact}</span>}
            </div>
          </div>
          {/* 转化按钮：会员入口常驻 */}
          {membership.loading ? <p role="status">{t("common.loading")}</p> : !membership.loggedIn && <Button onClick={() => startOAuthLogin(window.location.href)}>{t("layout.login")}</Button>}
          <Link to="/pricing" className="app-menu-cta" onClick={() => setOpen(false)}>
            <Crown size={14} />
            {membership.isMember
              ? `${t("layout.renew")}${membership.expiresAt ? ` · ${membership.expiresAt.slice(0, 10)}` : ""}`
              : t("layout.member_cta")}
          </Link>
          {/* 功能菜单 */}
          <div className="app-menu-list">
            {crown && <RecentAgentSessionsTrigger onOpen={() => setOpen(false)} />}
            <button className="app-dropdown-item" onClick={() => { setOpen(false); navigate(uiShellHref("/library", search)); }}>
              <Library size={14} /> {t("nav.library")}
            </button>
            <button className="app-dropdown-item" onClick={() => { setOpen(false); navigate(uiShellHref("/settings/models", search)); }}>
              <SlidersHorizontal size={14} /> {t("layout.model_settings")}
            </button>
            <button className="app-dropdown-item" onClick={() => { setOpen(false); navigate(uiShellHref("/settings/account", search)); }}>
              <User size={14} /> {t("layout.account_member")}
            </button>
            <button className="app-dropdown-item" onClick={() => { setOpen(false); navigate(uiShellHref("/settings/routing", search)); }}>
              <Network size={14} /> {t("layout.model_routing")}
            </button>
            <button className="app-dropdown-item" onClick={() => { setOpen(false); navigate(uiShellHref("/settings/costs", search)); }}>
              <Wallet size={14} /> {t("layout.costs")}
            </button>
            <button className="app-dropdown-item" onClick={() => { setOpen(false); navigate(uiShellHref("/settings/agent", search)); }}>
              <UserRound size={14} /> {t("layout.agent_settings")}
            </button>
            <div className="app-dropdown-divider" />
            <button className="app-dropdown-item" onClick={() => { setOpen(false); navigate("/site/docs"); }}>
              <FileText size={14} /> {t("layout.docs")}
            </button>
            <div className="app-menu-mobile-utilities">
              <Link to="/site" className="app-dropdown-item" onClick={() => setOpen(false)}>
                <Globe size={14} /> {t("nav.website")}
              </Link>
              <a href="https://github.com/OmMaBaMiHong/open-skoob" className="app-dropdown-item" target="_blank" rel="noreferrer noopener" onClick={() => setOpen(false)}>
                <img className="app-github-mark" src="/brand/github-invertocat.svg" alt="" width={14} height={14} /> GitHub
              </a>
              {/* 顶栏社媒簇 ≤1100px 隐藏，抽屉是窄屏的社媒入口；微信只有二维码没有落地页，留在顶栏悬浮卡 */}
              <a href="https://gaotk.com" className="app-dropdown-item" target="_blank" rel="noreferrer noopener" onClick={() => setOpen(false)}>
                <HeaderSocialIcon name="relay" /> 中转站
              </a>
              <a href="#" className="app-dropdown-item" onClick={() => setOpen(false)}>
                <HeaderSocialIcon name="douyin" /> 抖音
              </a>
              <a href="#" className="app-dropdown-item" onClick={() => setOpen(false)}>
                <HeaderSocialIcon name="x" /> X（Twitter）
              </a>
              <a href="#" className="app-dropdown-item" onClick={() => setOpen(false)}>
                <HeaderSocialIcon name="xiaohongshu" /> 小红书
              </a>
              <LanguageSelect variant="menu" />
            </div>
            <div className="app-dropdown-divider" />
            <ThemeSelect className="app-dropdown-item" />
            {membership.loggedIn && <><div className="app-dropdown-divider" />
            <button className="app-dropdown-item app-dropdown-danger" onClick={handleLogout}>
              <LogOut size={14} /> {t("layout.logout")}
            </button></>}
          </div>
        </div>
      )}
    </div>
  );
}

function Header({ web, desktop }: { web: boolean; desktop: boolean }) {
  const brandOpensWebsite = web && !desktop;
  const { pathname, search } = useLocation();
  const { t } = useI18n();
  const membership = useMembership();
  const headerRef = useRef<HTMLElement | null>(null);

  /*
   * 把顶栏的**实际高度**写进一个 CSS 变量。
   *
   * 手机上的导航抽屉要从顶栏下沿开始铺，原来写死 `top: 57px`。顶栏一改内边距、
   * 换个字号、或者哪天多一行提示条，抽屉就会盖住顶栏或者在中间露一道缝——
   * 而这种偏差在桌面上永远看不见。量出来最省事，也不会再过期。
   */
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const apply = () => {
      document.documentElement.style.setProperty("--app-header-h", `${el.offsetHeight}px`);
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <header className={`app-header${web ? " app-header--web" : ""}`} ref={headerRef}>
      <div className="app-header-inner">
        <div className="app-header-lead">
          <NavLink to={brandOpensWebsite ? "/site" : uiShellHref("/create", search)} className="app-brand" aria-label={brandOpensWebsite ? "焚诀官网" : undefined} onClick={() => { if (brandOpensWebsite) window.dispatchEvent(new Event(HOME_NAVIGATION_EVENT)); }}>
            <SkoobLogo className="app-brand-logo" />
            <strong className="app-brand-name">焚诀</strong>
          </NavLink>
          {/* 左簇 = 自家生态（中转站、GitHub），2026-10-16 拍板图稿 */}
          <HeaderSocialLinks side="left" />
        </div>

        <nav className="app-nav" aria-label={t("layout.main_navigation")}>
          {!web && <SegmentThumb watch={`${pathname}${search}`} />}
          {NAV_ITEMS.map(({ to, key }) => <Link key={to} to={uiShellHref(to, search)}
            aria-current={navActive(to, pathname, search) ? "page" : undefined}
            className={`app-nav-link${navActive(to, pathname, search) ? " is-active" : ""}`}>
            {t(key)}
          </Link>)}
        </nav>

        <div className="app-header-actions">
          {/* 右簇 = 外部社媒（抖音、微信、X、小红书），其后接账号工具；≤1100px 整簇隐藏进抽屉 */}
          <HeaderSocialLinks side="right" />
          {web && <LanguageSelect variant="compact" />}
          {!web && <Link to="/site" className="app-header-utility">{t("nav.website")}</Link>}
          {!web && <LanguageSelect />}
          <DataSourceSwitch />
          <RecentAgentSessions hideTrigger={web} />
          <NotificationBell />
          {!web && membership.loggedIn && !membership.isMember && <Link to="/pricing" className="app-member-entry" aria-label={t("layout.member")} title={t("layout.member")}><Crown size={13} /><span>{t("layout.member")}</span></Link>}
          <div className="app-account-desktop">
            <AccountDropdown crown={web} />
          </div>
        </div>
      </div>
    </header>
  );
}

function ConversationBack() {
  const navigate = useNavigate();
  const { t } = useI18n();
  return (
    <button
      className="app-conversation-back"
      onClick={() => navigate("/create")}
      title={t("layout.back_home")}
    >
      <ArrowLeft size={18} />
    </button>
  );
}

export function AppLayout() {
  const [runtimeShell] = useState(resolveUiShell);
  useDesktopUpdater();
  const { pathname } = useLocation();
  // Both runtimes use the same public creation homepage and its action-level sign-in.
  const shell = pathname === "/create" ? "web" : runtimeShell;
  const isConversation = pathname.startsWith("/conversation");
  // 2026-11-21 裁决：客户端与网页端统一顶栏布局，不再保留客户端侧栏。
  const isWorkspace = !isConversation && !["/site", "/pricing", "/workbench", "/auto", "/film", "/agent/"].some(path => pathname.startsWith(path)) && pathname !== "/agent";
  const body = (
    <div data-ui-shell={isWorkspace || pathname.startsWith("/workbench") ? shell : undefined} className={`app-layout${isWorkspace ? ` app-layout--${shell}` : ""}`}>
      {isConversation ? <ConversationBack /> : <><AnnouncementBar /><Header web={shell === "web"} desktop={runtimeShell === "desktop"} /></>}
      {pathname === "/create" && <RewardAnnouncement />}
      <main className="app-main"><Outlet /></main>
      <BottomNav />
    </div>
  );
  // Other desktop routes retain the existing desktop login gate.
  if (shell === "desktop") {
    return <UiShellContext.Provider value={shell}><ClientLoginGate>{body}</ClientLoginGate></UiShellContext.Provider>;
  }
  return <UiShellContext.Provider value={shell}>{body}</UiShellContext.Provider>;
}
import { DataSourceSwitch } from "./DataSourceSwitch";
