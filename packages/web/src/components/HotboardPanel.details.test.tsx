// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UiShellContext } from "../lib/ui-shell";
import { HotboardPanel } from "./HotboardPanel";
const fixture = vi.hoisted(() => ({ boards: vi.fn(), detail: vi.fn(), pick: vi.fn(), card: { id: "bs-test", title: "真实脑洞", genre: "奇幻", batchDate: "2026-09-30", synopsis: "列表摘要", premise: "前提", originalTitle: "来源", fullPlan: null } }));
vi.mock("../hooks/use-brainstorm-cards", () => ({ useBrainstormCards: () => ({ cards: [fixture.card], loading: false, error: null, hasMore: false }) }));
vi.mock("../lib/auth-storage", () => ({ readAuth: () => ({ userId: "1", token: "fixture" }), AUTH_CHANGED_EVENT: "skoob:auth-changed" }));
vi.mock("../lib/api", async original => ({ ...await original<object>(), fetchBrainstormCard: (...args: unknown[]) => fixture.detail(...args), fetchHotboards: (...args: unknown[]) => fixture.boards(...args), reportBrainstormEvents: vi.fn().mockResolvedValue(undefined) }));
let root: Root; let host: HTMLDivElement;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.matchMedia = vi.fn().mockReturnValue({ matches: true });
  fixture.detail.mockReset(); fixture.pick.mockReset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(<MemoryRouter><HotboardPanel onPick={fixture.pick} hotboardEnabled={false} presentation="deck" /></MemoryRouter>));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
async function click(selector: string) { await act(async () => host.querySelector<HTMLButtonElement>(selector)!.click()); }
it("reads full material only after opening, blocks summary creation on failure, and retries with all material", async () => {
  expect(fixture.detail).not.toHaveBeenCalled();
  fixture.detail.mockRejectedValueOnce(Error("network"));
  await click(".bs-preview button");
  expect(fixture.detail).toHaveBeenCalledWith("bs-test");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("重试");
  expect(host.querySelector<HTMLButtonElement>(".hb-case__go")!.disabled).toBe(true);
  const synopsis = "完整简介".repeat(300);
  fixture.detail.mockResolvedValue({ ...fixture.card, synopsis, fullPlan: { rules: ["必须保留的完整世界规则"] } });
  await click('[role="alert"] button');
  expect(host.textContent).toContain(synopsis);
  expect(host.querySelector<HTMLButtonElement>(".hb-case__go")!.disabled).toBe(false);
  await click(".hb-case__go");
  expect(fixture.pick.mock.calls[0][0]).toContain(synopsis);
  expect(fixture.pick.mock.calls[0][0]).toContain("必须保留的完整世界规则");
});
it("ignores a late detail response after closing the dialog", async () => {
  let resolve!: (v: unknown) => void;
  fixture.detail.mockReturnValue(new Promise(r => { resolve = r; }));
  await click(".bs-preview button"); await click(".hb-case__close");
  await act(async () => resolve({ ...fixture.card, fullPlan: { rules: ["晚到"] } }));
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(fixture.pick).not.toHaveBeenCalled();
});

it("client detail escapes the glass card and returns keyboard focus on Escape", async () => {
  fixture.detail.mockResolvedValue({ ...fixture.card, fullPlan: { rules: ["完整规则"] } });
  await act(async () => root.render(<MemoryRouter><HotboardPanel onPick={fixture.pick} hotboardEnabled={false} presentation="desk" /></MemoryRouter>));
  const trigger = host.querySelector<HTMLButtonElement>(".desk-story-cover")!;
  trigger.focus();
  await act(async () => trigger.click());
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(document.body.querySelector('.hb-case--desktop')).not.toBeNull();
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  expect(document.querySelector('.hb-case--desktop')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(fixture.pick).not.toHaveBeenCalled();
});

it.each([".inspiration-art", ".inspiration-open"])("returns focus to the client gallery's %s after a click that does not focus buttons", async selector => {
  fixture.detail.mockResolvedValue({ ...fixture.card, fullPlan: { rules: ["完整规则"] } });
  await act(async () => root.render(<MemoryRouter><UiShellContext.Provider value="desktop"><HotboardPanel onPick={fixture.pick} hotboardEnabled={false} presentation="workspace" /></UiShellContext.Provider></MemoryRouter>));
  const trigger = host.querySelector<HTMLButtonElement>(selector)!;
  expect(document.activeElement).not.toBe(trigger);
  await act(async () => trigger.click());
  expect(document.querySelector('.hb-case--desktop')).not.toBeNull();
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  expect(document.querySelector('.hb-case--desktop')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it.each(["workspace", "desk"] as const)("the %s selection waits for complete material and passes its source identity", async presentation => {
  await act(async () => root.render(<MemoryRouter><HotboardPanel onPick={fixture.pick} hotboardEnabled={false} presentation={presentation} /></MemoryRouter>));
  const action = presentation === "desk" ? ".desk-pick" : ".inspiration-use";
  let resolve!: (value: unknown) => void;
  fixture.detail.mockReturnValue(new Promise(r => { resolve = r; }));
  await click(action);
  expect(fixture.detail).toHaveBeenCalledWith("bs-test");
  expect(fixture.pick).not.toHaveBeenCalled();
  expect(host.querySelector<HTMLButtonElement>(action)!.disabled).toBe(true);
  await act(async () => resolve({ ...fixture.card, synopsis: "完整的故事内容", fullPlan: { rules: ["素材中的世界规则"] } }));
  expect(fixture.pick).toHaveBeenCalledOnce();
  expect(fixture.pick.mock.calls[0][0]).toContain("完整的故事内容");
  expect(fixture.pick.mock.calls[0][0]).toContain("素材中的世界规则");
  expect(fixture.pick.mock.calls[0][1]).toBe("bs-test");
});

it.each(["workspace", "desk"] as const)("the %s never uses a failed or incomplete source and permits a deliberate retry", async presentation => {
  await act(async () => root.render(<MemoryRouter><HotboardPanel onPick={fixture.pick} hotboardEnabled={false} presentation={presentation} /></MemoryRouter>));
  const action = presentation === "desk" ? ".desk-pick" : ".inspiration-use";
  fixture.detail.mockRejectedValueOnce(Error("network"));
  await click(action);
  expect(fixture.pick).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("草稿仍保留");
  fixture.detail.mockResolvedValueOnce(fixture.card);
  await click(action);
  expect(fixture.pick).not.toHaveBeenCalled();
  fixture.detail.mockResolvedValueOnce({ ...fixture.card, fullPlan: { rules: ["完整规则"] } });
  await click(action);
  expect(fixture.pick).toHaveBeenCalledOnce();
});

it("leaving the gallery before its source loads cannot change a later draft", async () => {
  await act(async () => root.render(<MemoryRouter><HotboardPanel onPick={fixture.pick} hotboardEnabled={false} presentation="workspace" /></MemoryRouter>));
  let resolve!: (value: unknown) => void;
  fixture.detail.mockReturnValue(new Promise(r => { resolve = r; }));
  await click(".inspiration-use");
  await act(async () => root.render(<MemoryRouter />));
  await act(async () => resolve({ ...fixture.card, fullPlan: { rules: ["晚到素材"] } }));
  expect(fixture.pick).not.toHaveBeenCalled();
});


it("client material browsing fetches only when opened and keeps the summary detail contract", async () => {
  fixture.boards.mockReset().mockResolvedValue({ boards: [], categories: [] });
  await act(async () => root.render(<MemoryRouter><UiShellContext.Provider value="desktop"><HotboardPanel onPick={fixture.pick} presentation="workspace" /></UiShellContext.Provider></MemoryRouter>));
  expect(fixture.boards).not.toHaveBeenCalled();
  expect(fixture.detail).not.toHaveBeenCalled();
  expect(host.querySelector("#hotboard-materials")?.hasAttribute("hidden")).toBe(true);
  const open = host.querySelector<HTMLButtonElement>("[aria-controls='hotboard-materials']")!;
  await act(async () => open.click());
  expect(fixture.boards).toHaveBeenCalledExactlyOnceWith("fiction", { refresh: false });
  expect(fixture.detail).not.toHaveBeenCalled();
  expect(open.getAttribute("aria-expanded")).toBe("true");
  await act(async () => open.click());
  expect(host.querySelector("#hotboard-materials")?.hasAttribute("hidden")).toBe(true);
  expect(fixture.boards).toHaveBeenCalledOnce();
});
