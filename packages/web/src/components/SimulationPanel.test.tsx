import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SimulationPanel } from "./SimulationPanel";
import type { SimulationConfigStage, SimulationSettings } from "../lib/api";
import type { SimRun } from "../lib/sim-feed";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const save = vi.fn();
const reload = vi.fn();
const settings: SimulationSettings = { enabled: true, cast: [], roster: [{ name: "甲", weight: 95 }, { name: "乙", weight: 60 }], stages: Object.fromEntries(["worldview", "outline", "chapterPlan", "volume", "chapterWrite", "simulate"].map(stage => [stage, { enabled: true, platform: "reddit", rounds: 6 }])) };
const render = async (stage: SimulationConfigStage = "outline", extra: Partial<Parameters<typeof SimulationPanel>[0]> = {}) => {
  await act(async () => root.render(<SimulationPanel stage={stage} label={stage} runs={[]} running compact={false} settings={settings} saving={false} error="" onSave={save} onReload={reload} {...extra} />));
};
const click = async (text: string) => {
  const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes(text))!;
  expect(button).toBeTruthy();
  await act(async () => button.click());
};
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); save.mockReset(); reload.mockReset(); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it.each(["worldview", "outline", "chapterPlan", "chapterWrite"] as const)("configures %s before any round exists, and pauses simulation independently", async stage => {
  await render(stage);
  await click("仿真设置");
  const rounds = host.querySelector<HTMLSelectElement>('[aria-label="仿真轮次"]')!;
  await act(async () => { rounds.value = "3"; rounds.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(save).toHaveBeenLastCalledWith({ stage, rounds: 3 });
  await click("暂停仿真");
  expect(save).toHaveBeenLastCalledWith({ enabled: false });
  await render(stage, { compact: true, running: false, settings: { ...settings, enabled: false } });
  expect(host.textContent).toContain("创作继续");
  expect(host.querySelector('[aria-label="仿真轮次"]')).toBeTruthy();
  await click("开启后续仿真");
  expect(save).toHaveBeenLastCalledWith({ enabled: true });
});

it("preserves records and settings while writing; progress is from the latest run", async () => {
  const run = (key: string, rounds: number): SimRun => ({ key, runId: key, stage: "outline", chapter: null, startedAt: 0, rounds: Array.from({ length: rounds }, (_, round) => ({ id: `${key}-${round}`, round, ts: 0, runId: key, stage: "outline", chapter: null, actions: [{ agent: "甲", type: "create_post", content: `原有记录${round}` }] })) });
  await render("outline", { compact: true, runs: [run("old", 6), run("new", 1)] });
  expect(host.textContent).toContain("已记录 1/6 轮");
  expect(host.querySelector(".wb-simfeed-content")).toBeNull();
  await click("展开仿真记录");
  expect(host.textContent).toContain("原有记录0");
  await click("仿真设置");
  const agents = host.querySelectorAll<HTMLInputElement>('.roster input');
  await act(async () => agents[1].click());
  expect(save).toHaveBeenLastCalledWith({ cast: ["甲"] });
  await render("outline", { compact: true, settings: { ...settings, cast: ["甲"] } });
  expect(host.querySelector<HTMLInputElement>('.roster input')!.disabled).toBe(true);
});

it("keeps loading and failed settings local, with a retry and no unsafe pause", async () => {
  await render("outline", { settings: null, error: "设置读取失败" });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("设置读取失败");
  expect(host.querySelector<HTMLButtonElement>('.btn-pause')?.disabled).toBe(true);
  await click("重新加载");
  expect(reload).toHaveBeenCalledOnce();
});
