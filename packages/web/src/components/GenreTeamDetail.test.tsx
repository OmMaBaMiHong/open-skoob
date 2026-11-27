import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GenreTeamDetail } from "./GenreTeamDetail";
import { genreTeamOf } from "../types/teams";
import { I18nProvider } from "../i18n";
const calls = vi.hoisted(() => ({ writing: vi.fn(), cluster: vi.fn() }));
vi.mock("../lib/api", () => ({ fetchJson: calls.writing, fetchGenreCluster: calls.cluster }));
vi.mock("./FeatureGate", () => ({ MemberLockChip: () => null }));
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  calls.writing.mockReset(); calls.cluster.mockReset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });
const genre = { id: "farming-flow", name: "种田流" };
async function render(info = genre) {
  await act(async () => root.render(<I18nProvider><GenreTeamDetail team={genreTeamOf(info)} genre={info} onSummon={() => {}} onOpenBook={() => {}} onOpenAgent={() => {}} /></I18nProvider>));
}
it("shows writing independently while the graph is pending", async () => {
  calls.writing.mockResolvedValue({ body: "真实种田写法" }); calls.cluster.mockReturnValue(new Promise(() => {}));
  await render();
  expect(host.textContent).not.toContain("读取流派写法");
  const button = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("注入文本全文"))!;
  await act(async () => button.click());
  expect(host.textContent).toContain("真实种田写法");
  expect(calls.cluster.mock.calls[0][1]).toBeInstanceOf(AbortSignal);
});
it("ends a failed writing read with a refresh message", async () => {
  calls.writing.mockRejectedValue(new Error("timeout")); calls.cluster.mockRejectedValue(new Error("graph"));
  await render();
  expect(host.textContent).toContain("流派写法没加载出来，刷新页面即可重试");
  expect(host.textContent).not.toContain("读取流派写法");
});
it("ends a timed-out read and retries when the detail is reopened", async () => {
  vi.useFakeTimers();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), ms);
    return controller.signal;
  });
  calls.writing.mockImplementationOnce((_path, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  })).mockResolvedValue({ body: "重试后的写法" });
  calls.cluster.mockResolvedValue({ books: [], agents: [], graphAvailable: false });
  await render();
  expect(host.textContent).toContain("读取流派写法");
  expect(timeout).toHaveBeenCalledWith(8000);
  await act(async () => vi.advanceTimersByTimeAsync(8000));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("刷新页面即可重试");
  expect(host.textContent).not.toContain("读取流派写法");
  await act(async () => root.render(null));
  await render();
  const button = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("注入文本全文"))!;
  await act(async () => button.click());
  expect(host.textContent).toContain("重试后的写法");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(calls.writing).toHaveBeenCalledTimes(2);
});
it("ignores late writing and graph results after another genre is selected", async () => {
  let oldWriting!: (value: { body: string }) => void;
  let oldCluster!: (value: unknown) => void;
  calls.writing.mockImplementationOnce(() => new Promise(resolve => { oldWriting = resolve; }))
    .mockResolvedValue({ body: "当前流派写法" });
  calls.cluster.mockImplementationOnce(() => new Promise(resolve => { oldCluster = resolve; }))
    .mockResolvedValue({ books: [], agents: [], graphAvailable: true });
  await render();
  const oldSignal = calls.writing.mock.calls[0][1].signal;
  await render({ id: "romance-sweet", name: "甜宠流" });
  expect(oldSignal.aborted).toBe(true);
  await act(async () => {
    oldWriting({ body: "过期流派写法" });
    oldCluster({ books: [{ id: "old-book", title: "过期书目", agentCount: 1 }], agents: [], graphAvailable: true });
  });
  const button = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("注入文本全文"))!;
  await act(async () => button.click());
  expect(host.textContent).toContain("当前流派写法");
  expect(host.textContent).not.toMatch(/过期流派写法|过期书目/);
});
it("does not fetch generic fallback content for an empty bounty shell", async () => {
  await render({ ...genre, status: "not_started", bountyYuan: 1 } as typeof genre);
  expect(host.textContent).toContain("虚位以待 · 定稿并公开后奖赏 ¥1");
  expect(calls.writing).not.toHaveBeenCalled(); expect(calls.cluster).not.toHaveBeenCalled();
});
