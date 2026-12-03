// @vitest-environment jsdom
import { act, StrictMode, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DeconstructionPage } from "../pages/DeconstructionPage";
import { DeconstructionBookCreationDialog } from "./DeconstructionBookCreationDialog";

const fixture = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], request: vi.fn(), useBook: vi.fn(), pause: vi.fn(), detail: vi.fn(), leaderboard: vi.fn(), detailStatus: "ready" }));
vi.mock("../lib/api", async original => ({ ...await original<object>(),
  useTianwangBook: (...args: unknown[]) => fixture.useBook(...args),
  fetchDeconstructions: async () => fixture.rows,
  fetchDeconLeaderboard: (...args: unknown[]) => fixture.leaderboard(...args),
  fetchJson: (...args: unknown[]) => fixture.request(...args),
  pauseDeconstruction: (...args: unknown[]) => fixture.pause(...args),
  fetchDeconstruction: (...args: unknown[]) => fixture.detail(...args),
  fetchAssetCategories: async () => [],
}));
vi.mock("../i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("./agent/DeconstructionChat", () => ({ DeconstructionChat: ({ interactionExtra }: { interactionExtra?: ReactNode }) => <>{interactionExtra}</> }));
vi.mock("./agent/DeconstructionLayout", () => ({ DeconstructionLayout: ({ children }: { children: ReactNode }) => <>{children}</> }));

const record = (extra: Record<string, unknown> = {}) => ({ slug: "record-1", title: "测试小说", stage: "idle", status: "failed", stageDone: 0, stageTotal: 7, currentMaster: null, currentMasterName: null, paused: false, idleMs: null, bookChapters: 300, scopeChapters: null, failedReason: "internal stack trace", percent: 0, deletedAt: null, hasCompleted: false, canDeletePermanently: true, canManage: true, public: false, canPublish: false, deleting: false, ...extra });
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); },
    close(this: HTMLDialogElement) { this.removeAttribute("open"); },
  });
  fixture.rows = [record()]; fixture.request.mockReset(); fixture.useBook.mockReset(); fixture.pause.mockReset(); fixture.detail.mockReset(); fixture.leaderboard.mockReset(); fixture.detailStatus = "ready";
  fixture.detail.mockImplementation(async () => ({ slug: "record-1", title: "测试小说", status: fixture.detailStatus, masters: [], paused: false, currentMaster: null }));
  fixture.request.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/publication")) return { canManage: true, canPublish: true, public: false };
    if (!init?.method && /^\/deconstruction-records\/[^/?]+$/u.test(path)) return fixture.rows.find(row => `/deconstruction-records/${row.slug}` === path);
    if (!init?.method) {
      const query = new URL(path, "http://localhost").searchParams;
      return { records: fixture.rows.filter(row => Boolean(row.deletedAt) === (query.get("deleted") === "true")) };
    }
    return { ok: true };
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
async function render() { await act(async () => root.render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><DeconstructionPage /></MemoryRouter>)); }
async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find(el => el.textContent === label || el.getAttribute("aria-label") === label);
  expect(button, `button ${label}`).toBeDefined();
  await act(async () => button!.click());
}
async function menu() { await click("测试小说更多操作"); }

it("keeps completed output completed after a failed attempt and never offers permanent deletion", async () => {
  fixture.rows = [record({ hasCompleted: true, canPublish: true, canDeletePermanently: true })];
  await render();
  expect(host.querySelector(".lib-row")?.textContent).toContain("已完成");
  expect(host.querySelector(".lib-row")?.textContent).toContain("用这本书创作");
  expect(host.textContent).not.toContain("internal stack trace");
  await menu();
  expect(document.querySelector('[role="menu"]')?.textContent).toContain("删除记录（可恢复）");
  expect(document.querySelector('[role="menu"]')?.textContent).not.toContain("永久删除");
});
it("keeps the selected row and confirmation open when permanent deletion fails", async () => {
  await render(); await menu(); await click("永久删除记录");
  fixture.request.mockRejectedValueOnce(new Error("500: internal database error"));
  await click("永久删除");
  expect(host.querySelectorAll(".lib-row")).toHaveLength(1);
  expect(document.querySelector("dialog[open]")).not.toBeNull();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("未能删除");
  expect(document.body.textContent).not.toContain("internal database error");
});
it("deletes only the selected record after server confirmation", async () => {
  fixture.rows.push(record({ slug: "record-2", title: "另一次任务" }));
  await render(); await menu(); await click("永久删除记录"); await click("永久删除");
  expect(fixture.request).toHaveBeenCalledWith("/deconstruction-records/record-1", expect.objectContaining({ method: "DELETE" }));
  expect(host.querySelectorAll(".lib-row")).toHaveLength(1);
  expect(host.querySelector(".lib-row")?.textContent).toContain("另一次任务");
});
it("shows deleted records and restores a completed record without changing publication", async () => {
  fixture.rows = [record({ deletedAt: "2026-09-20", hasCompleted: true, public: true })];
  await render(); await click("已删除"); await menu();
  expect(document.querySelector('[role="menu"]')?.textContent).not.toContain("永久删除");
  await click("恢复到列表");
  expect(fixture.request).toHaveBeenCalledWith("/deconstruction-records/record-1/restore", expect.objectContaining({ method: "POST" }));
  expect(host.querySelectorAll(".lib-row")).toHaveLength(0);
  expect(fixture.request.mock.calls.some(([path]) => String(path).endsWith("publication"))).toBe(false);
});
it("does not show delete actions for a running task or claim stop succeeded when pause is rejected", async () => {
  fixture.rows = [record({ status: "running" })]; fixture.pause.mockResolvedValue({ paused: false, message: "409 failure" });
  await render(); await menu();
  expect(document.querySelector('[role="menu"]')?.textContent).not.toContain("删除");
  await click("停止任务"); await click("确认停止");
  expect(host.querySelector(".lib-row")?.textContent).toContain("拆书中");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("未能停止");
});
it("preserves visibility if publication update fails", async () => {
  fixture.rows = [record({ hasCompleted: true, canPublish: true })];
  await render(); await menu(); await click("公开拆书成果");
  fixture.request.mockRejectedValueOnce(new Error("network failed")); await click("确认公开");
  expect(host.querySelector(".lib-row")?.textContent).not.toContain("报告已公开");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("无法确认公开结果");
});
it("uses the server reward amount only when the completed record is eligible", async () => {
  fixture.rows = [record({ hasCompleted: true, canPublish: true })];
  await render();
  const normal = fixture.request.getMockImplementation()!;
  fixture.request.mockImplementation((path, init) => path.endsWith("/publication") && !init?.method
    ? Promise.resolve({ public: false, canManage: true, canPublish: true, reward: { amountYuan: 1, status: "eligible" }, bounty: { amountYuan: 5, status: "eligible" } })
    : normal(path, init));
  await menu(); await click("公开领取奖励 ¥1");
  expect(document.querySelector("dialog")?.textContent).toContain("无法撤回为私密");
  expect([...document.querySelectorAll("dialog .dcr-dialog-reward")].map(line => line.querySelector("strong")?.textContent)).toEqual(["¥1", "¥5"]);
  await click("取消");
  expect(fixture.request.mock.calls.every(([, init]) => !init?.method)).toBe(true);
});
it("defaults to cancellation and does not delete when cancelled", async () => {
  await render(); await menu(); await click("永久删除记录");
  expect(document.activeElement?.textContent).toBe("取消");
  await click("取消");
  expect(fixture.request.mock.calls.every(([, init]) => !init?.method)).toBe(true);
  expect(host.querySelectorAll(".lib-row")).toHaveLength(1);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("测试小说更多操作");
});
it("soft deletes completed records only after the server confirms success", async () => {
  fixture.rows = [record({ hasCompleted: true, public: true })];
  await render(); await menu(); await click("删除记录（可恢复）");
  expect(document.querySelector("dialog")?.textContent).toContain("报告公开状态保持不变");
  await click("删除记录");
  expect(fixture.request).toHaveBeenCalledWith("/deconstruction-records/record-1/trash", expect.objectContaining({ method: "POST" }));
  expect(host.querySelectorAll(".lib-row")).toHaveLength(0);
});
it("keeps records visible while deletion is pending and when ok is false", async () => {
  await render(); await menu(); await click("永久删除记录");
  let finish: (value: { ok: boolean }) => void = () => {};
  fixture.request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await click("永久删除");
  expect(host.querySelectorAll(".lib-row")).toHaveLength(1);
  expect(document.querySelector<HTMLButtonElement>("dialog button")?.disabled).toBe(true);
  await act(async () => finish({ ok: false }));
  expect(host.querySelectorAll(".lib-row")).toHaveLength(1);
  expect(document.querySelector("dialog[open]")).not.toBeNull();
});
it("portals the menu outside the card and supports keyboard dismissal", async () => {
  await render(); await menu();
  const popup = document.querySelector('[role="menu"]')!;
  expect(popup.parentElement).toBe(document.body);
  expect(document.activeElement?.textContent).toBe("删除记录（可恢复）");
  await act(async () => popup.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  expect(document.activeElement?.textContent).toBe("永久删除记录");
  await act(async () => popup.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("测试小说更多操作");
});
it("offers only permanent deletion retry when cleanup has already started", async () => {
  fixture.rows = [record({ deleting: true, deletedAt: "2026-09-20", canDeletePermanently: false, canPublish: true })];
  await render(); await click("已删除"); await menu();
  expect(document.querySelector('[role="menu"]')?.textContent).toContain("重试永久删除");
  expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(1);
  await click("重试永久删除"); await click("永久删除");
  expect(fixture.request).toHaveBeenCalledWith("/deconstruction-records/record-1", expect.objectContaining({ method: "DELETE" }));
  expect(host.querySelectorAll(".lib-row")).toHaveLength(0);
});
it("refreshes cleanup state after a delete request fails and offers retry on reopening", async () => {
  await render(); await menu(); await click("永久删除记录");
  fixture.request.mockImplementationOnce(async () => {
    fixture.rows = [record({ deleting: true, canDeletePermanently: false })];
    throw new Error("cleanup interrupted");
  });
  await click("永久删除");
  expect(host.querySelector(".lib-row")?.textContent).toContain("删除中");
  await click("取消"); await menu();
  expect(document.querySelector('[role="menu"]')?.textContent).toContain("重试永久删除");
  expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(1);
});
it("links directly to the deconstruction upload intent", async () => {
  await render();
  expect([...host.querySelectorAll("a")].find(link => link.textContent === "去拆书")?.getAttribute("href")).toBe("/create?intent=deconstruct");
});
it("opens a cloud deconstruction in the local novel workbench with its cloud source cap", async () => {
  fixture.useBook.mockResolvedValue({ title: "云端母本", graphId: "graph-1", skillId: "novel-source-current" });
  function Destination() {
    const { state } = useLocation();
    return <output>{state.initialInput.summoned.caps[0].ref.id}</output>;
  }
  await act(async () => root.render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><Routes>
    <Route path="/" element={<DeconstructionBookCreationDialog book={{ slug: "record-1", graphId: "graph-1", title: "云端母本" }} cloudOrigin="https://skoob.cc" onClose={() => {}} />} />
    <Route path="/workbench" element={<Destination />} />
  </Routes></MemoryRouter>));
  await act(async () => document.querySelector<HTMLInputElement>('.template-book-actions input[value="novel"]')!.click());
  await click("进入工作台");
  expect(fixture.useBook).toHaveBeenCalledWith("cloud:graph-1", true);
  expect(host.querySelector("output")?.textContent).toBe("cloud:graph-1");
});
it("requests only the user task records until one book is clicked", async () => {
  fixture.rows = [record({ hasCompleted: true, canPublish: true, bounty: { amountYuan: 5, status: "eligible" } })];
  await act(async () => root.render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><Routes><Route path="/" element={<DeconstructionPage />} /><Route path="/deconstruction/:slug" element={<DeconstructionPage />} /></Routes></MemoryRouter>));
  expect(fixture.request.mock.calls.map(([path]) => path)).toEqual(["/deconstruction-records?deleted=false&include=cover"]);
  expect(fixture.detail).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("首个全书拆完并公开的用户奖励 ¥5");
  expect(fixture.leaderboard).not.toHaveBeenCalled();
  await click("用这本书创作");
  await act(async () => document.querySelector<HTMLInputElement>('.template-book-actions input[value="assets"]')!.click());
  await import("../pages/DeconstructionDetail");
  await click("查看拆书资产");
  await vi.waitFor(() => expect(fixture.detail).toHaveBeenCalledWith("record-1"));
});
it("reads every owned record once and filters search and categories without more requests", async () => {
  fixture.rows = Array.from({ length: 23 }, (_, index) => record({ slug: `record-${index}`, title: `测试书 ${index}`, hasCompleted: index === 0 }));
  await render();
  expect(host.querySelectorAll(".lib-row")).toHaveLength(23);
  expect(fixture.request).toHaveBeenCalledTimes(1);
  await click("已完成");
  expect(host.querySelectorAll(".lib-row")).toHaveLength(1);
  await click("全部");
  await act(async () => {
    const input = host.querySelector<HTMLInputElement>('[aria-label="搜索书名"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "测试书 22");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(host.querySelectorAll(".lib-row")).toHaveLength(1);
  expect(host.querySelector(".lib-row")?.textContent).toContain("测试书 22");
  expect(fixture.request).toHaveBeenCalledTimes(1);
});
it("shares the pending list request across development effect replays", async () => {
  await act(async () => root.render(<StrictMode><MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><DeconstructionPage /></MemoryRouter></StrictMode>));
  expect(fixture.request).toHaveBeenCalledTimes(1);
  expect(host.querySelectorAll(".lib-row")).toHaveLength(1);
  await menu();
  expect(fixture.request).toHaveBeenCalledTimes(2);
  expect(document.querySelector('[role="menuitem"]')).not.toBeNull();
});
it("loads only the selected record's action facts and preserves the list when loading fails", async () => {
  await render();
  fixture.request.mockRejectedValueOnce(new Error("offline"));
  await menu();
  expect(fixture.request).toHaveBeenLastCalledWith("/deconstruction-records/record-1", { cache: "no-store" });
  expect(host.querySelectorAll(".lib-row")).toHaveLength(1);
  expect(document.querySelector('[role="menu"]')?.textContent).toContain("无法读取操作信息");
  expect(document.querySelector('[role="menuitem"]')).toBeNull();
  await click("重试");
  expect(document.querySelector('[role="menu"]')?.textContent).toContain("永久删除记录");
});
it("starts a new upload instead of resetting completed output from detail", async () => {
  await import("../pages/DeconstructionDetail");
  await act(async () => root.render(<MemoryRouter initialEntries={["/deconstruction/record-1"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><Routes><Route path="/deconstruction/:slug" element={<DeconstructionPage />} /></Routes></MemoryRouter>));
  expect(host.querySelector('a[href="/create?intent=deconstruct"]')?.textContent).toContain("开始新任务");
  expect(host.textContent).not.toContain("从头重拆");
});
it("keeps the existing failed-detail restart entry", async () => {
  fixture.detailStatus = "failed";
  await import("../pages/DeconstructionDetail");
  await act(async () => root.render(<MemoryRouter initialEntries={["/deconstruction/record-1"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><Routes><Route path="/deconstruction/:slug" element={<DeconstructionPage />} /></Routes></MemoryRouter>));
  expect(host.textContent).toContain("从头重拆");
});

it.each([{ status: "running", paused: true, label: "已暂停" }, { status: "failed", paused: false, label: "已中断" }])("shows saved chapter progress while $label", async ({ status, paused, label }) => {
  fixture.rows = [record({ status, paused, bookChapters: 364, scopeChapters: 10, percent: 3 })];
  await render();
  expect(host.querySelector(".lib-row")?.textContent).toContain(label);
  expect(host.querySelector(".lib-row")?.textContent).toContain("已分析 10 / 364 章");
  expect(host.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("3");
  expect(host.querySelector(".lib-row")?.textContent).not.toContain("已完成");
});

it("batch deletion uses recoverable trash, excludes running and unowned records, and clears on category change", async () => {
  fixture.rows = [record(), record({ slug: "ready", title: "完成成果", hasCompleted: true, public: true }), record({ slug: "running", title: "执行任务", status: "running" }), record({ slug: "other", title: "他人任务", canManage: false })];
  await render(); await click("批量管理");
  expect(host.querySelector<HTMLInputElement>('[aria-label="选择执行任务"]')?.disabled).toBe(true);
  expect(host.querySelector<HTMLInputElement>('[aria-label="选择他人任务"]')?.disabled).toBe(true);
  await act(async () => host.querySelector<HTMLInputElement>('[aria-label="全选当前结果"]')!.click());
  expect(host.textContent).toContain("已选 2 项");
  await click("批量删除"); expect(document.querySelector("dialog")?.textContent).toContain("母本原文");
  await click("删除记录");
  const mutations = fixture.request.mock.calls.filter(([, init]) => init?.method);
  expect(mutations.map(([path]) => path)).toEqual(["/deconstruction-records/record-1/trash", "/deconstruction-records/ready/trash"]);
  expect(mutations.every(([, init]) => init.method === "POST")).toBe(true);
  expect(host.querySelectorAll(".lib-row")).toHaveLength(2);
  await click("完成"); await click("已完成");
  expect(host.querySelector('[aria-label="批量管理"]')).toBeNull();
});
