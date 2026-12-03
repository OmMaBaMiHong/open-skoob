import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { LibraryPage } from "./LibraryPage";

const fixture = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[], cloudBooks: [] as Record<string, unknown>[],
  download: vi.fn(), remove: vi.fn(), records: vi.fn(), publication: vi.fn(),
}));
vi.mock("../lib/api", async original => ({
  ...await original<object>(), fetchBookDirectory: async (source: string) => source === "cloud"
    ? { books: fixture.cloudBooks, cloudOrigin: "https://skoob.cc" } : { books: fixture.rows },
  deleteBook: (...args: unknown[]) => fixture.remove(...args),
  fetchJson: (...args: unknown[]) => fixture.records(...args),
  fetchLibraryWorkPublication: (...args: unknown[]) => fixture.publication(...args),
}));
vi.mock("../lib/download", () => ({ downloadLibraryFile: (...args: unknown[]) => fixture.download(...args) }));
vi.mock("../i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("../components/BookShareDialog", () => ({ BookShareDialog: () => null }));
vi.mock("../components/CoCreateDialog", () => ({ CoCreateDialog: () => null }));
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  fixture.download.mockReset().mockResolvedValue(undefined);
  fixture.rows = [{ id: "own", title: "我的测试作品", status: "paused", role: "owner" }, { id: "other", title: "保留作品", status: "paused", role: "spectator" }];
  fixture.cloudBooks = [];
  fixture.remove.mockReset(); fixture.remove.mockResolvedValue({ pending: false });
  fixture.records.mockReset().mockResolvedValue({ records: [] });
  fixture.publication.mockReset().mockResolvedValue({ locked: false });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
async function render(url="/library") { await act(async () => root.render(<MemoryRouter initialEntries={[url]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><LibraryPage /></MemoryRouter>)); }
async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find(el => el.textContent === label || el.getAttribute("aria-label") === label);
  expect(button, label).toBeDefined(); await act(async () => button!.click());
}
async function open() { await click("我的测试作品更多操作"); await click("永久删除作品"); }
it("separates long and short works",async()=>{
 fixture.rows.push({id:"8",kind:"short",title:"短篇成品",status:"succeeded",targetChapters:3});
 await render("/library?kind=short");expect(host.textContent).toContain("短篇成品");expect(host.textContent).not.toContain("我的测试作品");
});
it.each([
  { kind: "long", format: "Markdown", route: "/books/", extension: "md" },
  { kind: "short", format: "EPUB", route: "/shorts/", extension: "epub" },
])("downloads the selected format from the local $kind work menu", async ({ kind, format, route, extension }) => {
  fixture.rows = [{ id: "71", kind, title: "春风", chaptersWritten: 2, status: "succeeded", role: "owner" }];
  await render(`/library?kind=${kind}`);
  await click("春风更多操作");
  await click("下载");
  const dialog = document.querySelector<HTMLDialogElement>('dialog[aria-label="下载《春风》"]');
  expect(dialog?.open).toBe(true);
  await click(format);
  expect(fixture.download).toHaveBeenCalledWith(expect.stringContaining(`${route}71/export?format=${extension}`), `春风.${extension}`);
  expect(document.querySelector('dialog[aria-label="下载《春风》"]')).toBeNull();
});
it("mixes novels, short stories and deconstructions into one grid by update time", async () => {
  fixture.rows[0].updatedAt = "2026-11-21T06:00:00Z";
  fixture.rows.push({ id: "8", kind: "short", title: "短篇成品", status: "succeeded", targetChapters: 3, updatedAt: "2026-11-21T18:00:00Z" });
  fixture.records.mockResolvedValue({ records: [{ slug: "test-decon", title: "我的拆书", status: "ready", hasCompleted: true, updatedAt: "2026-11-22T07:00:00Z" }] });
  await render();
  expect(host.querySelectorAll(".lib-grid")).toHaveLength(1);
  expect(host.querySelectorAll(".library-results-toolbar")).toHaveLength(1);
  const rows = [...host.querySelectorAll(".lib-grid > .lib-row")];
  expect(rows.map(row => row.querySelector(".lib-row-title")?.textContent))
    .toEqual(["我的拆书", "短篇成品", "我的测试作品", "保留作品"]);
  expect(rows.map(row => row.querySelector(".lib-row-kind")?.getAttribute("data-kind")))
    .toEqual(["deconstruction", "short", "long", "long"]);
  expect(host.textContent).not.toContain("批量管理");
  expect(host.querySelector('a[href="/library/templates"]')).toBeNull();
});
it("filters the displayed long and short story statuses beside the shared search",async()=>{
 fixture.rows.push({id:"review",title:"待审小说",status:"outlining",creationLoop:{loopId:"loop",status:"awaiting_review"}},
  {id:"9",kind:"short",title:"短篇成品",status:"succeeded",targetChapters:3});
 await render();
 const filter=host.querySelector<HTMLSelectElement>(".library-search select")!;
 await act(async()=>{filter.value="awaiting_review";filter.dispatchEvent(new Event("change",{bubbles:true}));});
 expect(host.querySelectorAll(".lib-grid .lib-row")).toHaveLength(1);
 expect(host.textContent).toContain("待审小说");
 await act(async()=>{filter.value="completed";filter.dispatchEvent(new Event("change",{bubbles:true}));});
 expect(host.textContent).toContain("短篇成品");
 expect(host.textContent).not.toContain("待审小说");
});
it("requires confirmation and cancel restores focus without deleting", async () => {
  await render(); await open();
  expect(document.activeElement?.textContent).toBe("取消");
  expect(document.querySelector("dialog")?.textContent).toContain("母本、原文和共享模板会保留");
  await click("取消");
  expect(fixture.remove).not.toHaveBeenCalled();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("我的测试作品更多操作");
});
it("removes only the selected row after success and keeps pending consensus visible", async () => {
  await render(); await open(); fixture.remove.mockResolvedValueOnce({ pending: true, message: "等待全员确认" });
  await click("永久删除");
  expect(host.querySelectorAll(".lib-row")).toHaveLength(2);
  expect(host.querySelector('[role="status"]')?.textContent).toBe("等待全员确认");
  await open(); await click("永久删除");
  expect(fixture.remove).toHaveBeenCalledWith("own");
  expect(host.querySelectorAll(".lib-row")).toHaveLength(1);
  expect(host.textContent).toContain("保留作品");
});
it("keeps a failed deletion open for retry and never displays internal error details", async () => {
  await render(); await open(); fixture.remove.mockRejectedValueOnce(new Error("internal postgres details"));
  await click("永久删除");
  expect(document.querySelector("dialog[open]")).not.toBeNull();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("请重试");
  expect(host.querySelectorAll(".lib-row")).toHaveLength(2);
  expect(document.body.textContent).not.toContain("postgres");
  await click("永久删除"); expect(host.querySelectorAll(".lib-row")).toHaveLength(1);
});
it("disables repeat submission and cancellation while cleanup is in progress", async () => {
  await render(); await open(); let finish!: (value: { pending: boolean }) => void;
  fixture.remove.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await click("永久删除");
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("dialog button")];
  expect(buttons.every(button => button.disabled)).toBe(true);
  await act(async () => buttons[1].click()); expect(fixture.remove).toHaveBeenCalledTimes(1);
  await act(async () => finish({ pending: false })); expect(document.querySelector("dialog")).toBeNull();
});
it("does not offer deletion to spectators", async () => {
  await render(); await click("保留作品更多操作");
  expect(document.querySelector('[role="menu"]')?.textContent).not.toContain("删除");
});

it("batch selection excludes spectators and changing search clears hidden selections", async () => {
  fixture.rows.push({ id: "own2", title: "第二作品", role: "owner", status: "paused" });
  await render("/library?kind=long"); await click("批量管理");
  const all = host.querySelector<HTMLInputElement>('[aria-label="全选当前结果"]')!;
  await act(async () => all.click());
  expect(host.textContent).toContain("已选 2 项");
  expect(host.querySelector<HTMLInputElement>('[aria-label="选择保留作品"]')?.disabled).toBe(true);
  const search = host.querySelector<HTMLInputElement>(".page-search input")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "第二"); search.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(host.textContent).toContain("已选 0 项");
  await act(async () => all.click()); await click("批量删除"); await click("永久删除");
  expect(fixture.remove.mock.calls.map(([id]) => id)).toEqual(["own2"]);
});


it("switches to only cloud assets and prepares the original workbench without local mutation controls", async () => {
  fixture.cloudBooks.push({ id: "cloud:own", title: "云端历史作品", role: "owner", status: "paused", resourceOrigin: "cloud" });
  await render("/library?kind=long"); await click("library.source_cloud");
  const row = [...host.querySelectorAll(".lib-row")].find(row => row.textContent?.includes("云端历史作品"))!;
  expect(row.textContent).toContain("云端作品");
  expect(row.querySelector(".lib-cover-actions a")?.getAttribute("href")).toBe("/library/cloud%3Aown/open");
  await click("云端历史作品更多操作");
  expect([...row.querySelectorAll<HTMLAnchorElement>('[role="menuitem"]')].map(link => link.href)).toEqual([
    "https://skoob.cc/library/own", `https://skoob.cc/library?${new URLSearchParams({ kind: "long", q: "云端历史作品" })}`,
  ]);
  expect(host.textContent).not.toContain("我的测试作品");
  expect(host.textContent).not.toContain("批量管理");
  expect(host.querySelector(".library-categories [aria-current=page]")?.textContent).toBe("library.long");
  await click("library.source_local");
  expect(host.textContent).toContain("我的测试作品");
  expect(host.textContent).not.toContain("云端历史作品");
});

it("opens the corresponding cloud directory from the short story menu", async () => {
  const cloudOrigin = "https://skoob.cc";
  fixture.cloudBooks = [{ id: "cloud:8", kind: "short", title: "云短篇", resourceOrigin: "cloud", status: "succeeded" }];
  await render("/library?source=cloud");
  await click("云短篇更多操作");
  const hrefs = [...host.querySelectorAll<HTMLAnchorElement>('[role="menuitem"]')].map(link => link.href);
  expect(hrefs[0]).toContain(`${cloudOrigin}/short/8`);
  expect(hrefs[1]).toBe(`${cloudOrigin}/library?${new URLSearchParams({ kind: "short", q: "云短篇" })}`);
});

it("shows the finished work reward and permanent public version in the existing publishing dialog", async () => {
  fixture.rows = [{ id: "own", title: "我的完结长篇", status: "completed", role: "owner" }];
  fixture.publication.mockResolvedValue({ locked: false, reward: { status: "eligible", amountYuan: 1 } });
  await render("/library?kind=long");
  await click("我的完结长篇更多操作");
  await click("公开领取奖励 ¥1");
  expect(fixture.publication).toHaveBeenCalledWith("long", "own", expect.any(AbortSignal));
  expect(document.querySelector("dialog[open]")?.textContent).toContain("公开版本将永久保留，无法修改或撤回");
  expect(document.querySelector(".dsb-reward strong")?.textContent).toBe("¥1");
  await click("取消");
});

it("distinguishes local books, cloud workspaces and pending changes with truthful labels",async()=>{
 fixture.rows=[{id:"local",title:"纯本地作品",status:"paused",storageState:"local-only"},{id:"linked",title:"云端接续作品",status:"paused",storageState:"cloud-linked",cloudBookId:"original"},{id:"pending",title:"等待同步作品",status:"paused",storageState:"cloud-linked",cloudBookId:"pending",syncPending:true}];
 await render();
 const rows=[...host.querySelectorAll(".lib-row")];
 expect(rows[0].textContent).toContain("仅本地");expect(rows[1].textContent).toContain("云端同步 · 已在本地");expect(rows[2].textContent).toContain("待同步");
 expect(rows[1].querySelector(".lib-row-body")?.getAttribute("href")).toBe("/library/cloud%3Aoriginal/open");
});
