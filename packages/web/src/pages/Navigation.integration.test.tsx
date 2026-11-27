import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppLayout } from "../components/AppLayout";
import { DeAiVerdictChart } from "../components/DeAiVerdictChart";
import { I18nProvider } from "../i18n";
import { KnowledgeGraphPage } from "./KnowledgeGraphPage";
import type { GraphData, GraphNode } from "../lib/api";
import { LibraryPage } from "./LibraryPage";

const requests = vi.hoisted(() => ({ books: vi.fn(), records: vi.fn(), graph: vi.fn(), catalog: vi.fn(), isMember: true, loading: false }));
vi.mock("../lib/api", async original => ({ ...await original<object>(),
  fetchBooks: requests.books,
  fetchBookDirectory: async () => ({ books: await requests.books(), cloudStatus: "ready" }),
  fetchJson: requests.records,
  fetchDeconLeaderboard: async () => ({ rows: [] }),
  fetchKnowledgeGraphOverview: async () => ({ nodes: [
    { id: "general-1234abcd", label: "general-1234abcd", kind: "Book" },
    { id: "named-book", label: "真实书名", kind: "Book" },
  ], edges: [] }),
  fetchGraphData: requests.graph,
  fetchTianwangCatalog: requests.catalog,
}));
vi.mock("../hooks/use-membership", () => ({ useMembership: () => ({ loading: requests.loading, loggedIn: true, isMember: requests.isMember, user: { username: "读者" }, refresh: async () => {} }) }));
vi.mock("../components/agent/RecentAgentSessions", () => ({ RecentAgentSessions: () => null, RecentAgentSessionsTrigger: () => null }));

vi.mock("../components/knowledge-graph/GraphCanvas", () => ({ GraphCanvas: ({ graph, onNodeClick }: { graph: GraphData; onNodeClick: (id: string, node: GraphNode) => void }) => <div>{graph.nodes.map(node => <button key={node.id} onClick={() => onNodeClick(node.id, node)}>{node.label}</button>)}</div> }));

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  requests.isMember = true;
  requests.loading = false;
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  localStorage.setItem("skoob-locale", "zh");
  requests.books.mockReset().mockResolvedValue([]);
  requests.graph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
  requests.catalog.mockReset().mockResolvedValue({ authors: [] });
  requests.records.mockReset().mockResolvedValue({ records: [{
    slug: "old-book", title: "保留的拆书", status: "ready", hasCompleted: true,
    canManage: false, public: false, stageDone: 7, stageTotal: 7,
  }] });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

async function render(path: string) {
  let navigate!: ReturnType<typeof useNavigate>;
  let location!: ReturnType<typeof useLocation>;
  function State() { navigate = useNavigate(); location = useLocation(); return null; }
  await act(async () => root.render(<I18nProvider><MemoryRouter key={path} initialEntries={[path]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
    <State /><Routes><Route element={<AppLayout />}>
      <Route path="/create" element={<p>输入区</p>} />
      <Route path="/agents" element={<p>智能体页面</p>} />
      <Route path="/knowledge-graph" element={<KnowledgeGraphPage />} />
      <Route path="/library" element={<LibraryPage />} />
      <Route path="/deconstruction" element={<LibraryPage initialTab="deconstruction" />} />
      <Route path="/deconstruction/:slug" element={<p>原拆书详情</p>} />
      <Route path="/library/:bookId" element={<p>原作品详情</p>} />
    </Route></Routes>
  </MemoryRouter></I18nProvider>));
  return { get state() { return { location }; }, navigate: (to: string | number) => typeof to === "number" ? navigate(to) : navigate(to) };
}

it("uses the Web navigation and keeps deconstruction deep links in their existing pages", async () => {
  const router = await render("/create");
  expect([...host.querySelectorAll(".app-nav a")].map(a => a.textContent)).toEqual(["创作", "AI 检测", "智能体·专家团·技能", "知识图谱", "我的书库"]);
  const mobileAgents = host.querySelector<HTMLAnchorElement>(".app-tabbar a[href='/agents']")!;
  expect(mobileAgents.textContent).toBe("智能体");
  await act(async () => mobileAgents.click());
  expect(router.state.location.pathname).toBe("/agents");
  expect(mobileAgents.getAttribute("aria-current")).toBe("page");
  await act(async () => host.querySelector<HTMLAnchorElement>(".app-nav a[href='/knowledge-graph']")!.click());
  expect(router.state.location.pathname).toBe("/knowledge-graph");
  expect(host.textContent).toContain("真实书名");
  for (const selector of [".app-nav", ".app-tabbar"]) {
    expect(host.querySelectorAll(`${selector} [aria-current='page']`)).toHaveLength(1);
    expect(host.querySelector(`${selector} [aria-current='page']`)?.textContent).toBe("知识图谱");
  }
  await act(async () => router.navigate("/create?intent=deconstruct"));
  expect(router.state.location.search).toBe("?intent=deconstruct");
  for (const selector of [".app-nav", ".app-tabbar"]) {
    expect(host.querySelectorAll(`${selector} [aria-current='page']`)).toHaveLength(1);
    expect(host.querySelector(`${selector} [aria-current='page']`)?.textContent).toBe("创作");
  }
  await act(async () => router.navigate("/deconstruction/old-book"));
  expect(host.querySelector(".app-nav [aria-current='page']")?.textContent).toBe("我的书库");
  expect(host.textContent).toContain("原拆书详情");
  await act(async () => router.navigate("/library/existing-book"));
  expect(host.textContent).toContain("原作品详情");
});

it("fetches only the selected category and preserves it through refresh and history", async () => {
  const router = await render("/library?kind=long");
  expect(requests.books).toHaveBeenCalledOnce();
  expect(requests.records).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLAnchorElement>(".library-categories a[href='/library?tab=deconstruction']")!.click());
  expect(requests.records).toHaveBeenCalledWith("/deconstruction-records?deleted=false&include=cover&librarySource=local", { cache: "no-store" });
  expect(host.textContent).toContain("保留的拆书");
  await act(async () => host.querySelector<HTMLButtonElement>(".dcr .lib-grid .library-open-action")!.click());
  const dialog = document.querySelector('[role="dialog"] .template-book-actions')!;
  expect([...dialog.querySelectorAll("input")].map(input => input.value)).toEqual(["novel", "film", "assets"]);
  await act(async () => dialog.querySelector<HTMLInputElement>('input[value="assets"]')!.click());
  await act(async () => dialog.querySelector<HTMLButtonElement>("footer button")!.click());
  expect(router.state.location.pathname).toBe("/deconstruction/old-book");
  expect(requests.books).toHaveBeenCalledOnce();
  await act(async () => router.navigate(-2));
  expect(host.querySelector(".library-categories [aria-current='page']")?.textContent).toBe("长篇");
  requests.books.mockClear(); requests.records.mockClear();
  await render("/library?tab=deconstruction");
  expect(requests.books).not.toHaveBeenCalled();
  expect(host.querySelector(".library-categories [aria-current='page']")?.textContent).toBe("拆书");
});

it("uses the shared library search and refresh for deconstruction without duplicating its header or input", async () => {
  requests.records.mockResolvedValue({ records: [
    { slug: "old-book", title: "保留的拆书", status: "ready", hasCompleted: true },
    { slug: "other-book", title: "另一部小说", status: "ready", hasCompleted: true },
  ] });
  const router = await render("/library?tab=deconstruction&q=保留");
  expect(host.querySelectorAll(".library-shell input[type='text'], .library-shell input:not([type])")).toHaveLength(1);
  expect(host.querySelector(".dcr-heading")).toBeNull();
  expect(host.querySelector(".dcr-tabs")).toBeNull();
  expect(host.textContent).toContain("保留的拆书");
  expect(host.textContent).not.toContain("另一部小说");
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="刷新"]')!.click());
  expect(requests.records).toHaveBeenCalledTimes(2);
  const filter = host.querySelector<HTMLSelectElement>('.library-search select[aria-label="状态"]')!;
  await act(async () => { filter.value = "deleted"; filter.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(requests.records).toHaveBeenLastCalledWith("/deconstruction-records?deleted=true&include=cover&librarySource=local", { cache: "no-store" });
  await act(async () => host.querySelector<HTMLAnchorElement>('.library-categories a[href="/library?kind=long&q=%E4%BF%9D%E7%95%99"]')!.click());
  expect(router.state.location.search).toBe("?kind=long&q=%E4%BF%9D%E7%95%99");
});

it("preserves deconstruction filters and uses the cloud detail route for the same slug", async () => {
  requests.records.mockImplementation(async (path: string) => path.includes("librarySource=cloud")
    ? { cloudOrigin: "https://skoob.cc", records: [{ slug: "same", title: "同名云端拆书", status: "ready", hasCompleted: true }] }
    : { records: [{ slug: "same", title: "同名本地拆书", status: "ready", hasCompleted: true, canManage: true }] });
  const router = await render("/library?tab=deconstruction&q=同名&status=ready");
  expect(host.querySelector("#deconstruction-records .lib-row-title")?.textContent).toBe("同名本地拆书");
  await act(async () => host.querySelector<HTMLButtonElement>(".library-source-switch button:last-child")!.click());
  const query = new URLSearchParams(router.state.location.search);
  expect(Object.fromEntries(query)).toEqual({ tab: "deconstruction", q: "同名", status: "ready", source: "cloud" });
  const row = host.querySelector("#deconstruction-records .lib-row")!;
  expect(row.querySelector(".lib-row-title")?.textContent).toBe("同名云端拆书");
  await act(async () => row.querySelector<HTMLButtonElement>(".lib-menu-trigger")!.click());
  expect(row.querySelector('[role="menuitem"][href^="https://skoob.cc/deconstruction"]')?.getAttribute("href")).toBe("https://skoob.cc/deconstruction/same");
  expect(row.querySelector('[role="menuitem"][href^="https://skoob.cc/library"]')?.getAttribute("href")).toBe(`https://skoob.cc/library?${new URLSearchParams({ tab: "deconstruction", q: "同名云端拆书" })}`);
  await act(async () => row.querySelector<HTMLButtonElement>('button[role="menuitem"]')!.click());
  expect(document.querySelector(".template-book-actions header")?.textContent).toContain("同名云端拆书");
});

it("preserves the legacy record-list route and book query deep link", async () => {
  const router = await render("/deconstruction?book=old-book");
  expect(router.state.location.pathname).toBe("/deconstruction/old-book");
  expect(host.textContent).toContain("原拆书详情");
  expect(requests.books).not.toHaveBeenCalled();
});

it("keeps account tools reachable through the avatar and restores focus on Escape", async () => {
  await render("/create");
  expect(host.querySelector(".app-member-entry")).toBeNull();
  const trigger = host.querySelector<HTMLButtonElement>(".app-account-trigger")!;
  await act(async () => trigger.click());
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  const menu = host.querySelector("#account-menu")!;
  for (const label of ["模型设置", "模型路由", "LLM 账本", "个人Bot设置", "使用说明"]) expect(menu.textContent).toContain(label);
  expect(menu.querySelector(".app-menu-mobile-utilities")?.textContent).toContain("GitHub");
  expect(menu.querySelector(".app-menu-mobile-utilities .app-lang summary")).not.toBeNull();
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  expect(host.querySelector("#account-menu")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(host.querySelector(".app-member-crown")).not.toBeNull();
  requests.isMember = false;
  await render("/create");
  expect(host.querySelector(".app-member-crown")).toBeNull();
  expect(host.querySelector(".app-member-entry")).toBeNull();
});

it("keeps public utilities visible and changes language through a compact dropdown", async () => {
  await render("/create");
  const utilities = host.querySelector(".app-header-actions")!;
  expect(host.querySelector(".app-brand")?.getAttribute("href")).toBe("/site");
  expect(host.querySelector(".app-member-crown img")?.getAttribute("src")).toBe("/brand/member-crown.svg");
  // 2026-10-16 顶栏改版：GitHub/中转站在左簇（自家生态），社媒在 actions 头部（外部社媒）。
  const github = host.querySelector<HTMLAnchorElement>(".app-header-lead a[aria-label='GitHub']")!;
  expect(github.href).toBe("https://github.com/OmMaBaMiHong/open-skoob");
  expect(github.rel).toContain("noopener");
  expect(github.querySelector("img")?.getAttribute("src")).toBe("/brand/github-mark.svg");
  expect(host.querySelector<HTMLAnchorElement>(".app-header-lead a[aria-label='中转站']")?.href).toBe("https://gaotk.com/");
  // 抖音/微信无网页地址，走二维码悬浮卡（2026-10-16 老板提供抖音号 58660790791）。
  expect(utilities.querySelector("button[aria-label='抖音二维码']")).not.toBeNull();
  expect(utilities.querySelectorAll(".app-social-qrhost").length).toBe(2);
  const picker = utilities.querySelector<HTMLDetailsElement>(".app-lang")!;
  const language = picker.querySelector<HTMLElement>("summary")!;
  expect(language.textContent).toBe("CN");
  await act(async () => language.click());
  expect(picker.open).toBe(true);
  const options = picker.querySelectorAll<HTMLButtonElement>("button");
  expect([...options].map(option => option.textContent)).toEqual(["CN中文", "ENEnglish"]);
  await act(async () => options[1].click());
  expect(localStorage.getItem("skoob-locale")).toBe("en");
  expect(language.textContent).toBe("EN");
  expect(picker.open).toBe(false);
  expect(document.activeElement).toBe(language);
  expect(host.querySelector(".app-nav a")?.textContent).toBe("Create");
  await act(async () => { language.click(); options[0].click(); });
  expect(localStorage.getItem("skoob-locale")).toBe("zh");
  expect(language.textContent).toBe("CN");
  await act(async () => language.click());
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  expect(picker.open).toBe(false);
  await act(async () => language.click());
  await act(async () => document.body.click());
  expect(picker.open).toBe(false);
  expect(host.querySelector(".app-avatar img")?.getAttribute("src")).toBe("/brand/avatar-fire-spirit.png");
});

it("opens the web account menu while status loads and keeps it open when the status arrives", async () => {
  requests.loading = true;
  await render("/create");
  const trigger = host.querySelector<HTMLButtonElement>(".app-account-trigger")!;
  expect(trigger.disabled).toBe(false);
  expect(trigger.getAttribute("aria-busy")).toBe("true");
  expect(trigger.querySelector(".app-avatar img")).not.toBeNull();
  await act(async () => trigger.click());
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector("#account-menu [role='status']")?.textContent).toBe("加载中...");
  expect(host.querySelector("#account-menu .app-menu-badge")).toBeNull();
  requests.loading = false;
  await render("/create");
  expect(host.querySelector(".app-account-trigger")).toBe(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector("#account-menu [role='status']")).toBeNull();
  expect(host.querySelector("#account-menu .app-menu-badge")).not.toBeNull();
});

it("shows unknown detector values as empty and preserves actual zero-percent segments", async () => {
  await act(async () => root.render(<DeAiVerdictChart summary={null} />));
  expect([...host.querySelectorAll(".deai-legend b")].map(b => b.textContent)).toEqual(["—", "—", "—"]);
  await act(async () => root.render(<DeAiVerdictChart summary={{ value: 0.2, band: "human", bandLabel: "人工特征", meaning: "测试", sourceLine: "测试", ratios: { human: 0.8, suspect: 0, ai: 0.2 } }} />));
  expect([...host.querySelectorAll(".deai-legend b")].map(b => b.textContent)).toEqual(["80%", "0%", "20%"]);
});

it("hides an internal book identifier while preserving the drill-down query and real titles", async () => {
  await render("/knowledge-graph");
  expect(host.textContent).toContain("待补书名");
  expect(host.textContent).toContain("真实书名");
  expect(host.textContent).not.toContain("general-1234abcd");
  await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "待补书名")!.click());
  expect(requests.graph).toHaveBeenCalledWith("general-1234abcd");
});


it("keeps graph IDs separate and discards private data when the account changes", async () => {
  const data = { nodes: [{ id: "secret", label: "私密人物", kind: "Entity" }], edges: [] };
  requests.graph.mockResolvedValue(data);
  await render("/knowledge-graph");
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "真实书名")!.click());
  expect(requests.graph).toHaveBeenCalledWith("named-book");
  expect(host.textContent).toContain("私密人物");
  await act(async () => window.dispatchEvent(new Event("skoob:auth-changed")));
  expect(host.textContent).not.toContain("私密人物");
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "真实书名")!.click());
  expect(requests.graph).toHaveBeenCalledTimes(2);
});

it("puts the selected book in the URL and preserves its share button across refresh and history", async () => {
  requests.graph.mockImplementation(async (id: string) => ({ nodes: [{ id: `entity:${id}`, label: `人物:${id}`, kind: "Character" }], edges: [] }));
  const router = await render("/knowledge-graph");
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "真实书名")!.click());
  expect(router.state.location.search).toBe("?graphId=named-book");
  expect(host.querySelector(".kg-header")?.textContent).toContain("分享图谱");
  await act(async () => router.navigate(-1));
  expect(router.state.location.search).toBe("");
  expect(host.querySelector(".kg-header")?.textContent).not.toContain("分享图谱");
  await act(async () => router.navigate(1));
  expect(host.querySelector(".kg-header")?.textContent).toContain("分享图谱");
  requests.graph.mockClear();
  await render("/knowledge-graph?graphId=named-book");
  expect(requests.graph).toHaveBeenCalledWith("named-book");
  expect(host.querySelector(".kg-header h1")?.textContent).toBe("真实书名");
  expect(host.querySelector(".kg-header")?.textContent).toContain("分享图谱");
});

it("rejects a direct book URL outside the current visible graph directory", async () => {
  await render("/knowledge-graph?graphId=unreadable-book");
  expect(requests.graph).not.toHaveBeenCalled();
  expect(host.querySelector("[role='alert']")?.textContent).toContain("当前知识图谱目录");
  expect(host.querySelector(".kg-header")?.textContent).not.toContain("分享图谱");
});
it("cloud book graphs are not queried locally and the page links to the cloud site", async () => {
  await render("/knowledge-graph?graphId=cloud%3Aremote-book&previewShell=desktop");
  expect(requests.graph).not.toHaveBeenCalled();
  expect(requests.catalog).not.toHaveBeenCalled();
  expect(host.querySelector(".kg-empty a")?.getAttribute("href")).toBe("https://skoob.cc/knowledge-graph?graphId=remote-book");
  expect(host.textContent).toContain("云端书目的图谱在云端网站展示");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await act(async () => window.dispatchEvent(new Event("skoob:auth-changed")));
  expect(host.querySelector(".kg-empty a")).toBeNull();
  expect(host.textContent).toContain("真实书名");
});
it("unknown cloud: slugs likewise only guide to the cloud without a local graph request", async () => {
  await render("/knowledge-graph?graphId=cloud%3Aunknown");
  expect(requests.graph).not.toHaveBeenCalled();
  expect(host.querySelector(".kg-empty a")?.getAttribute("href")).toBe("https://skoob.cc/knowledge-graph?graphId=unknown");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("shows sharing as soon as a visible book opens while its graph is still loading", async () => {
  let finish!: (data: GraphData) => void;
  requests.graph.mockImplementation(() => new Promise<GraphData>(resolve => { finish = resolve; }));
  await render("/knowledge-graph?graphId=named-book");
  expect(host.textContent).toContain("首次加载这本书的图谱");
  expect(host.querySelector(".kg-header")?.textContent).toContain("分享图谱");
  await act(async () => finish({ nodes: [], edges: [] }));
  expect(host.querySelector(".kg-header")?.textContent).toContain("分享图谱");
});

it("shares the selected book URL without requesting a token or opening a dialog", async () => {
  const copy = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  await render("/knowledge-graph?graphId=named-book");
  const before = requests.records.mock.calls.length;
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "分享图谱")!.click());
  expect(copy).toHaveBeenCalledWith("https://skoob.cc/knowledge-graph?graphId=named-book");
  expect(host.querySelector("dialog")).toBeNull();
  expect(host.querySelector(".kg-header")?.textContent).toContain("已复制");
  expect(requests.records).toHaveBeenCalledTimes(before);
});


it("shares the unified top bar with the web form in the client shell", async () => {
  vi.stubGlobal("isTauri", true);
  await render("/create?tianmo=book");
  expect(host.querySelector(".client-side")).toBeNull();
  expect(host.querySelector(".app-header")).not.toBeNull();
  expect([...host.querySelectorAll(".app-nav a")].map(a => a.textContent)).toEqual(["创作", "AI 检测", "智能体·专家团·技能", "知识图谱", "我的书库"]);
});

it("uses the browser header without a client sidebar even at desktop width", async () => {
  await render("/create");
  expect(host.querySelector(".app-layout--web")).not.toBeNull();
  expect(host.querySelector(".client-side")).toBeNull();
  expect(host.querySelector(".app-nav")).not.toBeNull();
});

it("keeps the local client preview through top-bar navigation and reload", async () => {
  vi.stubGlobal("isTauri", true);
  const router = await render("/create?previewShell=desktop&tianmo=book");
  const brand = host.querySelector<HTMLAnchorElement>('.app-brand')!;
  expect(brand.getAttribute("href")).toBe("/create?previewShell=desktop");
  await act(async () => brand.click());
  expect(router.state.location.search).toBe("?previewShell=desktop");
  expect(host.querySelector('.app-nav a')?.getAttribute("href")).toContain("previewShell=desktop");
});


it("offers explicit system, light and dark preferences in the account menu", async () => {
  localStorage.removeItem("v2-theme-preference");
  await render("/create");
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="账户菜单"]')!.click());
  const theme = host.querySelector<HTMLSelectElement>('select[aria-label="外观主题"]')!;
  expect([...theme.options].map(option => [option.value, option.textContent])).toEqual([["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]]);
  expect(theme.value).toBe("system");
  await act(async () => { theme.value = "dark"; theme.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(localStorage.getItem("v2-theme-preference")).toBe("dark");
  await act(async () => { theme.value = "system"; theme.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(document.documentElement.dataset.theme).toBe("light");
});
