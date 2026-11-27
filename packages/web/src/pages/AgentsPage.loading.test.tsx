import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { AgentsPage } from "./AgentsPage";

const mock = vi.hoisted(() => ({ query: "", teams: vi.fn(), agents: vi.fn(), books: vi.fn(), genres: vi.fn(), masters: vi.fn(), skills: vi.fn(), skill: vi.fn(), profile: vi.fn(), profiles: vi.fn(), navigate: vi.fn(), store: vi.fn(), uninstall: vi.fn(), install: vi.fn() }));
vi.mock("../lib/api", async original => ({ ...await original<object>(),
  fetchAgentTeamDirectory: async () => ({ teams: await mock.teams() }), fetchAgentCards: (...args: unknown[]) => mock.agents(...args),
  fetchAgentProfile: (uid: string) => mock.profile(uid), fetchTeamProfiles: (...args: unknown[]) => mock.profiles(...args),
  fetchAgentTemplates: async () => [],
  fetchBooks: () => mock.books(), fetchGenres: (params: unknown) => mock.genres(params),
  fetchDeconstructionMasters: () => mock.masters(), fetchSkills: (...args: unknown[]) => mock.skills(...args), fetchSkill: (...args: unknown[]) => mock.skill(...args),
  fetchSkillStore: () => mock.store(), uninstallSkill: (id: string) => mock.uninstall(id), installSkill: (id: string) => mock.install(id),
}));
vi.mock("../components/FeatureGate", () => ({ FeatureGatePage: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("../hooks/use-installed-skills", () => ({ useInstalledSkills: () => ({ isInstalled: () => false, toggle: vi.fn(), installed: [] }) }));
vi.mock("../i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("react-router-dom", () => ({ useNavigate: () => mock.navigate, useSearchParams: () => [new URLSearchParams(mock.query)] }));
let root: Root; let host: HTMLDivElement;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mock.query = "";
  mock.teams.mockReset().mockResolvedValue([{ bookId: "book-a", title: "测试作品", agentCount: 450 }]);
  mock.profile.mockReset(); mock.profiles.mockReset().mockResolvedValue([]);
  mock.agents.mockReset().mockResolvedValue([]); mock.books.mockReset().mockResolvedValue([]);
  mock.genres.mockReset().mockResolvedValue([]); mock.masters.mockReset().mockResolvedValue([]); mock.skills.mockReset().mockResolvedValue([]);
  mock.navigate.mockReset(); mock.store.mockReset().mockResolvedValue([]);
  mock.uninstall.mockReset().mockResolvedValue(undefined); mock.install.mockReset().mockResolvedValue(undefined);
  mock.skill.mockReset().mockResolvedValue({ id: "deslop-zh", assetId: "41", version: 2, name: "用户方法", body: "保留未命中句。" });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(<AgentsPage />));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
it("shows a missing-skill notice without marking the package as installed", async () => {
  const item = { id: 'missing_method', assetId: '41', version: 1, name: '用户方法', source: 'project', installed: false };
  mock.skills.mockResolvedValue([]); mock.store.mockResolvedValue([item]);
  mock.install.mockResolvedValue({ changed: false, message: '这份技能暂不可用，已跳过。' });
  await act(async () => host.querySelectorAll<HTMLButtonElement>('.wb2-zones button')[1]!.click());
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>('.wb2-subtabs button')].find(button => button.textContent?.includes('市场'))!.click());
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="安装 用户方法"]')!.click());
  expect(host.textContent).toContain('技能提示：这份技能暂不可用，已跳过。');
  expect(host.textContent).not.toContain('技能操作失败');
  expect(host.querySelector('button[aria-label="安装 用户方法"]') !== null).toBe(true);
});
it("loads metadata for the list and reads one fixed document only when expanded or edited", async () => {
  const item = { id: "deslop-zh", assetId: "41", version: 2, name: "用户方法", source: "project", editable: true };
  mock.skills.mockResolvedValue([item]);
  mock.store.mockResolvedValue([{ ...item, isMine: true }]);
  await act(async () => host.querySelectorAll<HTMLButtonElement>(".wb2-zones button")[1]!.click());
  expect(mock.skills).toHaveBeenCalledWith({ summary: true });
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".wb2-card-main")].find(button => button.textContent?.includes("用户方法"))!.click());
  expect(mock.skill).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLButtonElement>(".wb2-md-toggle")!.click());
  expect(mock.skill).toHaveBeenCalledExactlyOnceWith(item);
  expect(host.querySelector(".wb2-md-pre")?.textContent).toBe("保留未命中句。");
  await act(async () => host.querySelector<HTMLButtonElement>(".wb2-modal-x")!.click());
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".wb2-subtabs button")].find(button => button.textContent?.includes("市场"))!.click());
  await act(async () => host.querySelector<HTMLButtonElement>('button[title="编辑"]')!.click());
  expect(mock.skill).toHaveBeenCalledTimes(2);
  expect([...host.querySelectorAll("textarea")].some(field => field.value === "保留未命中句。")).toBe(true);
});
it("opens the home card's requested team using the authorized summary and existing member detail", async () => {
  mock.query = "team=book%3Abook-a";
  await act(async () => root.render(<AgentsPage key="home-link" />));
  expect(host.querySelector('.wb2-modal')?.textContent ?? host.textContent).toContain('《测试作品》专家团');
  expect(mock.agents).toHaveBeenCalledWith('book-a');
});
it("loads team summaries and genre cards without all books, agents or platform definitions", () => {
  expect(mock.teams).toHaveBeenCalledOnce(); expect(mock.genres).toHaveBeenCalledWith({ card: true });
  expect(mock.agents).not.toHaveBeenCalled(); expect(mock.books).not.toHaveBeenCalled();
  expect(mock.masters).not.toHaveBeenCalled(); expect(mock.skills).not.toHaveBeenCalled();
  expect(host.textContent).toContain("450 条人物与设定资料");
});
it("shows genre teams directly and keeps knowledge graph out of the agent page controls", () => {
  expect(host.querySelector('.wb2-genres')).not.toBeNull();
  expect(host.querySelector('details.wb2-genres')).toBeNull();
  expect(host.querySelector('.wb2-genres h2')!.textContent).toBe('agents.genre_groups');
  expect(host.querySelector('.wb2-top')!.textContent).not.toContain('知识图谱');
});
it("loads only the selected book's member cards on opening its team", async () => {
  const team = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("《测试作品》专家团"));
  expect(team).toBeDefined(); await act(async () => team!.click());
  expect(mock.agents).toHaveBeenCalledWith("book-a");
  expect(mock.agents.mock.calls.every(([params]) => params === "book-a")).toBe(true);
  expect(mock.profiles).not.toHaveBeenCalled();
});
it("renders the team list without waiting for the genre request", async () => {
  mock.genres.mockReturnValue(new Promise(() => {}));
  await act(async () => root.render(<AgentsPage key="slow-genres" />));
  expect(host.textContent).toContain("《测试作品》专家团");
});
it("renders returned genre cards and the skill view while team summaries are pending", async () => {
  mock.teams.mockReturnValue(new Promise(() => {}));
  mock.genres.mockResolvedValue([{ id: "farming-flow", name: "种田流", summary: "真实流派卡片" }]);
  await act(async () => root.render(<AgentsPage key="slow-teams" />));
  expect(host.querySelector('.wb2-grow')?.textContent).toContain("种田流");
  expect(host.querySelector('.wb2-load')).not.toBeNull();
  expect(host.textContent).not.toContain("还没有作品专家团");
  expect(mock.agents).not.toHaveBeenCalled(); expect(mock.skills).not.toHaveBeenCalled();
  await act(async () => host.querySelectorAll<HTMLButtonElement>(".wb2-zones button")[1]!.click());
  expect(host.querySelector('.wb2-load')).toBeNull();
  expect(host.textContent).toContain("我的技能");
  expect(mock.skills).toHaveBeenCalledOnce();
});
it("keeps genre cards through a team failure and preserves the team retry", async () => {
  mock.teams.mockReset().mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValue([{ bookId: "book-b", title: "重试作品", agentCount: 2 }]);
  mock.genres.mockResolvedValue([{ id: "farming-flow", name: "种田流" }]);
  await act(async () => root.render(<AgentsPage key="failed-teams" />));
  expect(host.querySelector('.wb2-grow')?.textContent).toContain("种田流");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("专家团列表读取失败");
  await act(async () => host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  expect(host.querySelector('.wb2-grow')?.textContent).toContain("种田流");
  expect(host.textContent).toContain("《重试作品》专家团");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(mock.teams).toHaveBeenCalledTimes(2);
});

it("requests one profile only after clicking its role card", async () => {
  const card = { uid: "role-a", name: "单角色", graphId: "book-a", tier: "major", agentType: "", plotWeight: 90, flowTags: [], persona: "简介", bio: "简介" };
  mock.agents.mockResolvedValue([card]); mock.profile.mockResolvedValue({ ...card, goal: "详情目标" });
  const team = [...host.querySelectorAll<HTMLButtonElement>(".wb2-card")].find(button => button.textContent?.includes("《测试作品》专家团"));
  await act(async () => team!.click());
  expect(mock.profile).not.toHaveBeenCalled();
  const role = [...host.querySelectorAll<HTMLButtonElement>(".wb2-md-member")].find(button => button.textContent?.includes("单角色"));
  expect(role).toBeDefined(); await act(async () => role!.click());
  expect(mock.profile).toHaveBeenCalledExactlyOnceWith("role-a"); expect(host.textContent).toContain("详情目标");
  expect(mock.profiles).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLButtonElement>(".wb2-modal-x")!.click());
  expect(host.textContent).toContain("《测试作品》专家团");
  expect(host.querySelector(".wb2-md-member")?.textContent).toContain("单角色");
});
it("reports member request failure and retries only the selected team", async () => {
  mock.agents.mockRejectedValueOnce(new Error("unavailable"));
  const team = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("《测试作品》专家团"));
  await act(async () => team!.click()); expect(host.textContent).toContain("成员读取失败");
  const retry = [...host.querySelectorAll("button")].find(button => button.textContent === "重试");
  await act(async () => retry!.click());
  expect(mock.agents.mock.calls).toEqual([["book-a"], ["book-a"]]);
});

it("loads full team profiles only when the user expands the complete settings", async () => {
  mock.agents.mockResolvedValue([{ uid: "member-a", name: "成员", graphId: "book-a", tier: "major", agentType: "", plotWeight: 90, flowTags: [], persona: "短人设", bio: "短简介" }]);
  mock.profiles.mockResolvedValue([{ uid: "member-a", name: "成员", graphId: "book-a", tier: "major", agentType: "", plotWeight: 90, flowTags: [], persona: "完整人设", bio: "完整简介", goal: "完整目标" }]);
  const team = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("《测试作品》专家团"));
  await act(async () => team!.click()); expect(mock.profiles).not.toHaveBeenCalled();
  const expand = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("查看 完整设定"));
  expect(expand).toBeDefined(); await act(async () => expand!.click());
  expect(mock.profiles).toHaveBeenCalledExactlyOnceWith("book-a", 0); expect(host.textContent).toContain("完整目标");
});

const pageCards = (n = 100) => Array.from({ length: n }, (_, i) => ({ uid: `page-${i}`, name: `角色${i}`, graphId: "book-a", tier: "major", agentType: "", plotWeight: 90, flowTags: [], persona: "短人设", bio: "短简介" }));
it("appends member pages, keeps the total summary and reads only loaded profiles", async () => {
  const first = pageCards(); const last = { ...first[0]!, uid: "last", name: "末页成员" };
  mock.agents.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("retry")).mockResolvedValueOnce([last]);
  mock.profiles.mockResolvedValueOnce(first).mockResolvedValueOnce([last]);
  const team = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("《测试作品》专家团"));
  await act(async () => team!.click()); expect(host.textContent).toContain("450 条人物与设定资料");
  const expand = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("查看 完整设定"));
  await act(async () => expand!.click()); expect(mock.profiles.mock.calls).toEqual([["book-a", 0]]);
  const more = [...host.querySelectorAll("button")].find(b => b.textContent === "加载更多成员");
  await act(async () => more!.click()); expect(host.textContent).toContain("角色99"); expect(host.textContent).toContain("成员读取失败");
  const retry = [...host.querySelectorAll("button")].find(b => b.textContent === "重试");
  await act(async () => retry!.click()); expect(host.textContent).toContain("末页成员");
  expect(mock.agents.mock.calls).toEqual([["book-a"], ["book-a", 100], ["book-a", 100]]);
  expect(mock.profiles.mock.calls).toEqual([["book-a", 0], ["book-a", 100]]);
  expect([...host.querySelectorAll("button")].some(b => b.textContent === "加载更多成员")).toBe(false);
});

it("separates advisors from novel entities and skills, searches by purpose, and summons the same capability", async () => {
  mock.skills.mockResolvedValue([
    { id: "relationship-coach", catalogGroup: "strategist", name: "狗头军师", source: "project", description: "感情线与对白设计" },
    { id: "novel-source-bk", catalogGroup: "source-team", name: "诡秘之主专家团", source: "project" },
    { id: "chapter-quality-gate", name: "章节质量门禁", source: "project" },
    { id: "golden-first-chapter", name: "黄金一章", source: "external" },
  ]);
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".wb2-subtabs button")].find(b => b.textContent === "智能体")!.click());
  expect(mock.skills).toHaveBeenCalledOnce(); expect(mock.agents).not.toHaveBeenCalled(); expect(mock.store).not.toHaveBeenCalled();
  const input = host.querySelector<HTMLInputElement>(".wb2-search input")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "感情线"); input.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(host.querySelectorAll(".wb2-card-t")).toHaveLength(1);
  await act(async () => host.querySelector<HTMLButtonElement>(".wb2-card")!.click());
  await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === "选用智能体")!.click());
  expect(mock.navigate).toHaveBeenCalledWith("/create", { state: { summonedSkillIds: ["relationship-coach"] } });
  await act(async () => host.querySelector<HTMLButtonElement>(".wb2-modal-x")!.click());
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, ""); input.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => host.querySelectorAll<HTMLButtonElement>(".wb2-zones button")[1]!.click());
  expect([...host.querySelectorAll(".wb2-card-t")].map(b => b.textContent)).toEqual(["黄金一章", "章节质量门禁"]);
  expect(mock.skills).toHaveBeenCalledOnce(); expect(mock.agents).not.toHaveBeenCalled();
});
it("keeps members under their team and ignores a previous team's late page", async () => {
  let resolveOld!: (v: unknown) => void;
  mock.teams.mockResolvedValue([{ bookId: "book-a", title: "前一本", agentCount: 1 }, { bookId: "book-b", title: "后一本", agentCount: 1 }]);
  await act(async () => root.render(<AgentsPage key="two-teams" />));
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".wb2-subtabs button")].find(b => b.textContent === "自建分身")!.click());
  expect(mock.agents).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLButtonElement>(".wb2-subtabs button")!.click());
  mock.agents.mockReturnValueOnce(new Promise(r => { resolveOld = r; })).mockResolvedValueOnce([{ ...pageCards(1)[0]!, uid: "new", name: "后一本成员" }]);
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".wb2-card")].find(b => b.textContent?.includes("《前一本》"))!.click());
  await act(async () => host.querySelector<HTMLButtonElement>(".wb2-modal-x")!.click());
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".wb2-card")].find(b => b.textContent?.includes("《后一本》"))!.click());
  await act(async () => resolveOld([{ ...pageCards(1)[0]!, name: "前一本迟到成员" }]));
  expect(host.textContent).toContain("后一本成员"); expect(host.textContent).not.toContain("前一本迟到成员");
  expect(mock.agents.mock.calls).toEqual([["book-a"], ["book-b"]]);
});

it("filters entity categories separately from plot roles without fetching detail", async () => {
  mock.agents.mockResolvedValue([
    { uid: "loc", name: "旧城", kind: "Location", agentType: "background", plotWeight: 3, flowTags: [] },
    { uid: "person", name: "城主", kind: "character", agentType: "faction_leader", plotWeight: 80, flowTags: [] },
  ]);
  await act(async () => host.querySelector<HTMLButtonElement>(".wb2-card")!.click());
  const location = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "地点");
  expect(location).toBeDefined();
  await act(async () => location!.click());
  expect([...host.querySelectorAll(".wb2-md-member")].map(b => b.textContent)).toEqual([expect.stringContaining("旧城")]);
  expect(mock.agents).toHaveBeenCalledExactlyOnceWith("book-a");
  expect(mock.profile).not.toHaveBeenCalled();
});

it("unbinds the chosen asset without mixing two same-slug skills", async () => {
  const items = [{ id: "deslop-zh", assetId: "41", name: "第一套方法", installed: true }, { id: "deslop-zh", assetId: "42", name: "第二套方法", installed: true }];
  mock.skills.mockResolvedValue(items); mock.store.mockResolvedValue(items);
  await act(async () => host.querySelectorAll<HTMLButtonElement>(".wb2-zones button")[1]!.click());
  mock.store.mockResolvedValue([items[0], { ...items[1], installed: false }]);
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="卸载 第二套方法"]')!.click());
  expect(mock.uninstall).toHaveBeenCalledExactlyOnceWith("42");
  expect(host.querySelector('button[aria-label="卸载 第一套方法"]')).not.toBeNull();
  expect(host.querySelector('button[aria-label="安装 第二套方法"]')).not.toBeNull();
});
