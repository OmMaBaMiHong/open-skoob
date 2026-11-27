// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UiShellContext } from "../lib/ui-shell";
import { ScanRankings } from "./ScanRankings";
import type { HotboardSnapshot, ScanPlatform } from "../lib/api";
const platforms: ScanPlatform[] = [
  { id: "fanqie", name: "番茄小说", mode: "long", boards: [{ id: "hot", name: "热门榜", sampleCount: 8 }, { id: "rising", name: "黑马榜", sampleCount: 1 }] },
  { id: "qimao", name: "七猫小说", mode: "long", boards: [] },
];
const snapshots: HotboardSnapshot[] = [
  { id: "hot", name: "番茄小说·热门榜", category: "fiction", items: Array.from({ length: 8 }, (_, i) => ({ id: `book-${i}`, title: `真实长书名 ${i}`, heatLabel: "4.75万在读", meta: { author: "真实作者", category: "东方玄幻" } })) },
  { id: "rising", name: "番茄小说·黑马榜", category: "fiction", items: [{ id: "rising-book", title: "黑马作品", heatLabel: "100月票" }] },
];
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
async function render(view: "ranking" | "highlights") {
  await act(async () => root.render(<UiShellContext.Provider value="desktop"><ScanRankings platforms={platforms} snapshots={snapshots} loading={false} error="" onRefresh={vi.fn()} view={view} onAnalyze={vi.fn()} /></UiShellContext.Provider>));
}
it("renders one channel preview, retains missing channels and opens the exact source book", async () => {
  await render("highlights");
  expect(host.querySelectorAll(".sr-channel-preview")).toHaveLength(2);
  expect(host.textContent).toContain("七猫小说暂未采集到书目");
  await act(async () => host.querySelector<HTMLButtonElement>(".sr-channel-preview button")!.click());
  expect(host.querySelector("dialog")?.textContent).toContain("番茄小说·热门榜 · 第 1 名");
  expect(host.querySelector("dialog")?.textContent).toContain("真实长书名 0");
});
it.each([".sr-channel-preview button", ".sr-title", ".sr-eye"])("returns focus to the clicked %s when the native browser does not focus buttons", async selector => {
  await render(selector.includes("preview") ? "highlights" : "ranking");
  const trigger = host.querySelector<HTMLButtonElement>(selector)!;
  expect(document.activeElement).not.toBe(trigger);
  await act(async () => trigger.click());
  const close = host.querySelector<HTMLButtonElement>(".sr-close")!;
  close.focus();
  await act(async () => close.click());
  expect(host.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});
it("starts with five books, expands every source book and switches boards without mixing metrics", async () => {
  await render("ranking");
  expect(host.querySelectorAll("tbody tr")).toHaveLength(5);
  expect(host.querySelector(".sr-metric")?.textContent).toContain("4.75万在读");
  expect(host.querySelectorAll(".sr-work .sr-cover")).toHaveLength(5);
  await act(async () => host.querySelector<HTMLButtonElement>(".sr-expand")!.click());
  expect(host.querySelectorAll("tbody tr")).toHaveLength(8);
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".sr-boards button")].find(button => button.textContent === "黑马榜")!.click());
  expect(host.querySelectorAll("tbody tr")).toHaveLength(1);
  expect(host.querySelector("tbody")?.textContent).toContain("黑马作品");
  expect(host.querySelector(".sr-metric")?.textContent).toContain("100月票");
});
