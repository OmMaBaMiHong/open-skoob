import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { AgentsPage } from "./AgentsPage";

/**
 * 专家团会员锁（2026-10-04）：浏览永远开放；流派专家团卡挂小锁，
 * 详情里的召唤动作未开会员时只弹升级引导，不再跳创作页。
 */
const mock = vi.hoisted(() => ({
  teams: vi.fn(), agents: vi.fn(), books: vi.fn(), genres: vi.fn(), masters: vi.fn(),
  skills: vi.fn(), profile: vi.fn(), profiles: vi.fn(), navigate: vi.fn(), store: vi.fn(),
  featureAllowed: vi.fn(),
}));
vi.mock("../lib/api", async original => ({ ...await original<object>(),
  fetchAgentTeamSummaries: () => mock.teams(), fetchAgentCards: (...args: unknown[]) => mock.agents(...args),
  fetchAgentProfile: (uid: string) => mock.profile(uid), fetchTeamProfiles: (...args: unknown[]) => mock.profiles(...args),
  fetchAgentTemplates: async () => [],
  fetchBooks: () => mock.books(), fetchGenres: (params: unknown) => mock.genres(params),
  fetchDeconstructionMasters: () => mock.masters(), fetchSkills: () => mock.skills(),
  fetchSkillStore: () => mock.store(),
}));
vi.mock("../hooks/use-features", () => ({ useFeatureAllowed: (key: string) => mock.featureAllowed(key) }));
vi.mock("../hooks/use-installed-skills", () => ({ useInstalledSkills: () => ({ isInstalled: () => false, toggle: vi.fn(), installed: [] }) }));
vi.mock("../i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("react-router-dom", () => ({ useNavigate: () => mock.navigate, useSearchParams: () => [new URLSearchParams()] }));

const genre = {
  id: "xuanhuan", name: "玄幻", category: "", summary: "升级流大全",
  bookCount: 12, agentCount: 340,
};

let root: Root; let host: HTMLDivElement;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mock.featureAllowed.mockReset().mockImplementation((key: string) => key !== "agents.summon");
  mock.teams.mockReset().mockResolvedValue([]);
  mock.genres.mockReset().mockResolvedValue([genre]);
  mock.agents.mockReset().mockResolvedValue([]); mock.books.mockReset().mockResolvedValue([]);
  mock.masters.mockReset().mockResolvedValue([]); mock.skills.mockReset().mockResolvedValue([]);
  mock.profiles.mockReset().mockResolvedValue([]); mock.profile.mockReset();
  mock.navigate.mockReset(); mock.store.mockReset().mockResolvedValue([]);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(<AgentsPage />));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it("未开会员：流派卡挂小锁，浏览与点开详情不受限", () => {
  expect(mock.featureAllowed("agents.summon")).toBe(false);
  const card = host.querySelector(".wb2-grow");
  expect(card).not.toBeNull();
  expect(card!.querySelector(".fgate-chip")).not.toBeNull();
});

it("未开会员点召唤：弹升级引导（含查看会员套餐入口），不跳创作页", async () => {
  const card = [...host.querySelectorAll<HTMLButtonElement>(".wb2-grow")].find(b => b.textContent?.includes("玄幻"));
  expect(card).toBeDefined();
  await act(async () => card!.click());
  const summon = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("召唤专家团"));
  expect(summon).toBeDefined();
  expect(summon!.querySelector(".fgate-chip")).not.toBeNull();
  await act(async () => summon!.click());
  expect(mock.navigate).not.toHaveBeenCalled();
  const modal = document.querySelector(".fgate-backdrop");
  expect(modal).not.toBeNull();
  expect(modal!.textContent).toContain("专家团是会员功能");
  // 已登录给「查看会员套餐」，未登录给「登录后使用」——两态必有其一。
  const cta = modal!.querySelector("a[href='/pricing']") ?? [...modal!.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("登录后使用"));
  expect(cta).toBeDefined();
});

it("开会员：卡上无锁，召唤直达创作页", async () => {
  mock.featureAllowed.mockImplementation(() => true);
  await act(async () => root.render(<AgentsPage key="member" />));
  expect(document.querySelector(".wb2-grow .fgate-chip")).toBeNull();
  const card = [...document.querySelectorAll<HTMLButtonElement>(".wb2-grow")].find(b => b.textContent?.includes("玄幻"));
  await act(async () => card!.click());
  const summon = [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("召唤专家团"));
  await act(async () => summon!.click());
  expect(mock.navigate).toHaveBeenCalledWith("/create", expect.objectContaining({ state: expect.objectContaining({ summonedCaps: expect.any(Array) }) }));
});
