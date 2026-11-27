import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopAgentTeamCard } from "./DesktopAgentTeamCard";
import { SIX_MASTER_TEAM } from "../types/teams";

const mock = vi.hoisted(() => ({ loggedIn: true, summaries: vi.fn(), members: vi.fn() }));
vi.mock("../lib/auth-storage", () => ({ readAuth: () => mock.loggedIn ? { token: "test" } : null, AUTH_CHANGED_EVENT: "skoob:auth-changed" }));
vi.mock("../lib/api", async original => ({ ...await original<object>(), fetchAgentTeamSummaries: mock.summaries, fetchAgentCards: mock.members }));
vi.mock("react-router-dom", () => ({ useLocation: () => ({ search: "?previewShell=desktop" }), Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => <a href={to} {...props}>{children}</a> }));
vi.mock("./LiquidSurface", () => ({ LiquidSurface: ({ children, className }: { children: React.ReactNode; className: string }) => <div className={className}>{children}</div> }));
let root: Root; let host: HTMLDivElement;
const changed = vi.fn();
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mock.loggedIn = true; changed.mockReset();
  mock.summaries.mockReset().mockResolvedValue([{ bookId: "real-book", title: "真实作品", agentCount: 48 }]);
  mock.members.mockReset().mockResolvedValue([
    { uid: "lead", name: "主角甲", kind: "character", agentType: "protagonist", portraitUrl: "https://example.test/real-portrait.png", graphId: "real-book", sourceScope: { analyzedChapters: 10, totalChapters: 364 } },
    { uid: "item", name: "道具乙", kind: "artifact", agentType: "background", graphId: "real-book" },
    { uid: "mentor", name: "导师丙", kind: "character", agentType: "ally_mentor", graphId: "real-book" },
    { uid: "foe", name: "对手丁", kind: "character", agentType: "antagonist", graphId: "real-book" },
    { uid: "org", name: "势力戊", kind: "organization", agentType: "faction_leader", graphId: "real-book" },
    { uid: "rule", name: "规则己", kind: "rule", agentType: "background", graphId: "real-book" },
    { uid: "place", name: "地点庚", kind: "location", agentType: "background", graphId: "real-book" },
    { uid: "concept", name: "概念辛", kind: "concept", agentType: "specialist", graphId: "real-book" },
    { uid: "ability", name: "能力壬", kind: "ability", agentType: "specialist", graphId: "real-book" },
    { uid: "event", name: "事件癸", kind: "event", agentType: "background", graphId: "real-book" },
  ]);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
async function render() { await act(async () => root.render(<StrictMode><DesktopAgentTeamCard onTeamName={changed} /></StrictMode>)); }
it("shows one authorized team, actual members and portraits, with the shared avatar fallback", async () => {
  await render();
  expect(host.textContent).toContain("《真实作品》专家团");
  expect(host.textContent).toContain("48 个智能体 · 已分析 10 章 · 已加载 10 个");
  expect([...host.querySelectorAll('.desk-team-members strong')].map(e => e.textContent)).toEqual(["主角甲", "对手丁", "导师丙", "道具乙", "势力戊", "规则己", "地点庚", "概念辛", "能力壬", "事件癸"]);
  expect([...host.querySelectorAll('.desk-team-members a > span:last-child')].map(e => e.textContent)).toEqual(["主角型", "反派/对立型", "盟友/导师型", "器物", "组织", "规则", "地点", "概念", "能力", "事件"]);
  expect(host.querySelector('img')?.getAttribute('src')).toBe("https://example.test/real-portrait.png");
  expect(host.querySelectorAll('[data-portrait-source="portrait"]')).toHaveLength(1);
  expect(host.querySelectorAll('[data-portrait-source="role-example"]')).toHaveLength(9);
  expect(mock.members.mock.calls.every(args => args[0] === "real-book" && args[4] === undefined)).toBe(true);
  expect(host.querySelector('.desk-team-members')?.getAttribute('tabindex')).toBe('0');
  const href = host.querySelector<HTMLAnchorElement>('.desk-agent-actions a')!.getAttribute('href')!;
  const params = new URL(href, 'https://local.test').searchParams;
  expect(params.get('team')).toBe('book:real-book'); expect(params.get('previewShell')).toBe('desktop');
  expect(host.textContent).toContain('无画像时显示类型示意');
});
it("falls back to a labeled illustration if a real portrait fails, preserving the member identity", async () => {
  await render();
  await act(async () => host.querySelector('img')!.dispatchEvent(new Event('error')));
  expect(host.querySelectorAll('[data-portrait-source="role-example"]')).toHaveLength(10);
  expect(host.querySelector('.desk-team-members strong')?.textContent).toBe('主角甲');
  expect(host.querySelector('.desk-team-members a')?.getAttribute('aria-label')).toContain('主角甲');
});
it("shows the existing writing team to guests without requesting private rosters", async () => {
  mock.loggedIn = false; await render();
  expect(host.textContent).toContain(SIX_MASTER_TEAM.name);
  expect([...host.querySelectorAll('.desk-team-members strong')].map(e => e.textContent)).toEqual(SIX_MASTER_TEAM.members.map(member => member.name));
  expect(mock.summaries).not.toHaveBeenCalled(); expect(mock.members).not.toHaveBeenCalled();
});
it("preserves distinct same-name members and their own portraits and categories", async () => {
  mock.members.mockResolvedValue([
    { uid: 'person-id', name: '同名', kind: 'character', agentType: 'protagonist', portraitUrl: 'https://example.test/person.png' },
    { uid: 'concept-id', name: '同名', kind: 'concept', agentType: 'specialist', portraitUrl: 'https://example.test/concept.png' },
  ]);
  await render();
  expect(host.querySelectorAll('.desk-team-members a')).toHaveLength(2);
  expect([...host.querySelectorAll('img')].map(e => e.getAttribute('src'))).toEqual(['https://example.test/person.png', 'https://example.test/concept.png']);
  expect([...host.querySelectorAll('.desk-team-members a > span:last-child')].map(e => e.textContent)).toEqual(['主角型', '概念']);
});
it("renders the directory first page without silently truncating the roster or inventing unloaded members", async () => {
  mock.summaries.mockResolvedValue([{ bookId: 'real-book', title: '真实作品', agentCount: 130 }]);
  mock.members.mockResolvedValue(Array.from({ length: 100 }, (_, i) => ({ uid: `agent-${i}`, name: `成员${i}`, kind: 'character', agentType: 'supporting' })));
  await render();
  expect(host.querySelectorAll('.desk-team-members a')).toHaveLength(100);
  expect(host.textContent).toContain('130 个智能体 · 已加载 100 个');
  expect(host.textContent).toContain('成员99');
  expect(host.textContent).not.toContain('成员100');
});
it("does not retain the previous identity's team when an old response arrives after logout", async () => {
  let complete!: (value: unknown) => void;
  mock.members.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  await render(); mock.loggedIn = false;
  await act(async () => window.dispatchEvent(new Event('skoob:auth-changed')));
  await act(async () => complete([{ name: '私有成员', agentType: 'protagonist' }]));
  expect(host.textContent).toContain(SIX_MASTER_TEAM.name);
  expect(host.textContent).not.toContain('私有成员'); expect(host.textContent).not.toContain('真实作品');
});
it("shows the existing built-in team with retry when the private roster is unavailable", async () => {
  mock.members.mockRejectedValue(new Error('unavailable')); await render();
  expect(host.textContent).toContain(SIX_MASTER_TEAM.name);
  expect(host.textContent).toContain('作品专家团暂未加载');
  expect(host.textContent).not.toContain('真实作品');
  mock.members.mockResolvedValue([{ name: '恢复的成员', agentType: 'protagonist' }]);
  await act(async () => host.querySelector<HTMLButtonElement>('.desk-team-retry')!.click());
  expect(host.textContent).toContain('恢复的成员');
});

it("switches between the user's book teams and the built-in team with 换一个", async () => {
  sessionStorage.removeItem("skoob.desktop-team-index");
  mock.summaries.mockResolvedValue([{ bookId: 'real-book', title: '真实作品', agentCount: 2 }, { bookId: 'second-book', title: '第二本', agentCount: 1 }]);
  mock.members.mockImplementation((bookId: string) => Promise.resolve(bookId === 'second-book' ? [{ uid: 'b1', name: '第二本主角', kind: 'character', agentType: 'protagonist' }] : [{ uid: 'a1', name: '甲', kind: 'character', agentType: 'protagonist' }]));
  await render();
  expect(host.textContent).toContain('真实作品');
  const next = () => act(async () => host.querySelector<HTMLButtonElement>('[aria-label="换一个专家团"]')!.click());
  await next(); expect(host.textContent).toContain('第二本主角');
  await next(); expect(host.textContent).toContain(SIX_MASTER_TEAM.name);
  await next(); expect(host.textContent).toContain('真实作品');
  sessionStorage.removeItem("skoob.desktop-team-index");
});
