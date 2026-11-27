import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopTemplateCard } from "./DesktopTemplateCard";
import { fetchAssetPage, fetchGraphData } from "../lib/api";

vi.mock("../lib/api", () => ({ fetchAssetPage: vi.fn(), fetchGraphData: vi.fn() }));
vi.mock("react-router-dom", () => ({ useLocation: () => ({ search: "?previewShell=desktop" }), Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => <a href={to} {...props}>{children}</a> }));
vi.mock("./LiquidSurface", () => ({ LiquidSurface: ({ children, className }: { children: React.ReactNode; className: string }) => <div className={className}>{children}</div> }));
const books = [
  { id: "a", slug: "book-a", graphId: "graph-a", title: "第一本书", genre: "仙侠", tags: ["修真"], author: "作者甲", ready: true, status: "ready" as const },
  { id: "b", slug: "book-b", graphId: "graph-b", title: "第二本书", genre: "奇幻", tags: [], author: "作者乙", ready: true, status: "ready" as const },
];
const open = vi.fn(), use = vi.fn(), pending = vi.fn();
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  sessionStorage.removeItem("skoob.desktop-template-preview");
  vi.resetAllMocks();
  vi.mocked(fetchGraphData).mockImplementation(async id => ({ nodes: [{ id: "main", label: id === "graph-a" ? "吕阳" : "姜烬", kind: "Character" }, { id: "mentor", label: "导师", kind: "Character" }], edges: [{ id: "edge", source: "mentor", target: "main", type: "MENTORS" }] }));
  vi.mocked(fetchAssetPage).mockImplementation(async slug => ({ items: [{ id: "worldview", name: "世界观", fields: [{ label: "主角", value: slug === "book-a" ? "吕阳" : "姜烬" }] }], total: 1, offset: 0 } as never));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
async function render(busy: string | null = null) {
  await act(async () => root.render(<DesktopTemplateCard templates={books} loading={false} error={null} onOpen={open} onUse={use} onPendingAction={pending} useBusy={busy} useError={null} onRetry={() => {}} />));
}
it("uses the current book's real protagonist backdrop and opens each structure with that book and section", async () => {
  await render();
  expect(host.querySelector('.book-graph-main-name')?.textContent).toBe('吕阳');
  expect(host.querySelector('.book-graph-preview')?.classList.contains('is-background')).toBe(true);
  const buttons = host.querySelectorAll<HTMLButtonElement>('.desk-template-structure button');
  await act(async () => { for (const button of buttons) button.click(); });
  expect(open.mock.calls.map(args => [args[0].id, args[1], args[2].protagonist.label])).toEqual([['a', 'plot', '吕阳'], ['a', 'relations', '吕阳'], ['a', 'rules', '吕阳']]);
  await act(async () => host.querySelector<HTMLButtonElement>('.desk-pick')!.click());
  expect(use).toHaveBeenCalledWith(books[0]);
});
it("switches the recommendation and backdrop without selecting a source, and retains busy-state protection", async () => {
  await render();
  await act(async () => host.querySelector<HTMLButtonElement>('.desk-refresh')!.click());
  expect(host.querySelector('.book-graph-main-name')?.textContent).toBe('姜烬');
  expect(fetchGraphData).toHaveBeenLastCalledWith('graph-b');
  expect(fetchAssetPage).toHaveBeenLastCalledWith('book-b', 'opening');
  expect(use).not.toHaveBeenCalled();
  await render('b');
  expect(host.querySelector<HTMLButtonElement>('.desk-pick')!.disabled).toBe(true);
  expect(host.querySelector('.desk-pick')?.textContent).toContain('正在选用');
});
it("shows pending books without fetching nonexistent assets or allowing source selection", async () => {
  const book = { ...books[0], ready: false, status: "preset" as const, canUse: false };
  await act(async () => root.render(<DesktopTemplateCard templates={[book]} loading={false} error={null} onOpen={open} onUse={use} onPendingAction={pending} useBusy={null} useError={null} onRetry={() => {}} />));
  expect(host.textContent).toContain("第一本书");
  expect(host.textContent).toContain("待拆书");
  expect(host.querySelector('.desk-pick')?.textContent).toContain("去拆书");
  expect([...host.querySelectorAll<HTMLButtonElement>('.desk-template-structure button')].every(button => button.disabled)).toBe(true);
  expect(fetchAssetPage).not.toHaveBeenCalled();
  expect(fetchGraphData).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLButtonElement>('.desk-pick')!.click());
  expect(pending).toHaveBeenCalledWith(book);
  expect(use).not.toHaveBeenCalled();
});
