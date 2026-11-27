// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ModelEvalPage } from "./ModelEvalPage";
import { ModelEvalDetailPage } from "./ModelEvalDetailPage";
const api = vi.hoisted(() => ({ list: vi.fn(), detail: vi.fn(), refresh: vi.fn() }));
vi.mock("../lib/api", () => ({ fetchModelEvalReports: api.list, fetchModelEvalReport: api.detail, refreshModelEval: api.refresh }));
const report = { slug: "flow", title: "全流程测评", period: "第 01 期", date: "2026.07.07", summary: "真实模型写作报告", url: "https://benchmark.soloent.ai", tags: ["全流程"], metrics: { modelCount: 4, sampleCount: 12 },
  dims: [{ key: "human", label: "正文创作", max: 80 }, { key: "guide", label: "引导互动", max: 5 }, { key: "bill", label: "每轮账单", max: 6, prefix: "¥", lower: true }],
  models: [{ id: "a", name: "Model A", human: 40, guide: null, bill: 1.71, total: 100, cost: 9 }, { id: "b", name: "Model B", human: 75, guide: 4, bill: 3.59, total: 1 }, { id: "c", name: "Model C", human: 20, total: 0.1 }, { id: "d", name: "Model D", human: 1, total: 0 }], recs: {}, patterns: [] };
let root: Root; let host: HTMLDivElement;
function Location() { return <output data-location>{useLocation().pathname + useLocation().search}</output>; }
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  api.list.mockReset().mockResolvedValue({ reports: [report], crawledAt: "2026-09-04T00:00:00Z" }); api.detail.mockReset().mockResolvedValue(report); api.refresh.mockReset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
async function render(url: string) {
  await act(async () => root.render(<MemoryRouter initialEntries={[url]}><Location /><Routes><Route path="/create" element={<ModelEvalPage embedded />} /><Route path="/model-eval" element={<ModelEvalPage />} /><Route path="/model-eval/:slug" element={<ModelEvalDetailPage />} /></Routes></MemoryRouter>));
}
it("shows latest charts immediately and expands history in place with no source link", async () => {
  const old = { ...report, slug: "old", title: "历史测评" };
  api.list.mockResolvedValue({ reports: [report, old], crawledAt: "2026-09-04T00:00:00Z" });
  await render("/create?tianmo=eval&intent=create");
  expect(api.detail).toHaveBeenCalledExactlyOnceWith("flow", true);
  expect(host.querySelector(".me-latest .me-chart")).not.toBeNull();
  expect(host.querySelectorAll(".me-latest .me-chart--primary li")).toHaveLength(4);
  expect(host.querySelectorAll(".me-latest tbody tr")).toHaveLength(4);
  expect(host.querySelector(".me-back")).toBeNull();
  expect(host.textContent).not.toContain("数据来源");
  expect(host.querySelector('a[href*="benchmark"]')).toBeNull();
  const history = host.querySelector<HTMLDetailsElement>(".me-history-report")!;
  expect(history.open).toBe(false); expect(history.querySelector("table")).toBeNull();
  await act(async () => { history.querySelector("summary")!.click(); history.dispatchEvent(new Event("toggle")); });
  expect(api.detail).toHaveBeenCalledWith("old", true); expect(history.querySelector(".me-chart")).not.toBeNull();
  expect(host.querySelector("[data-location]")?.textContent).toBe("/create?tianmo=eval&intent=create");
  expect(host.querySelectorAll(".me-latest tbody tr")).toHaveLength(4);
  const chart = history.querySelector(".me-chart");
  await act(async () => { history.querySelector("summary")!.click(); history.dispatchEvent(new Event("toggle")); });
  await act(async () => { history.querySelector("summary")!.click(); history.dispatchEvent(new Event("toggle")); });
  expect(history.querySelector(".me-chart")).toBe(chart); expect(api.detail).toHaveBeenCalledTimes(2);
});
it("uses source dimensions, includes every model, keeps nulls and yuan costs", async () => {
  await render("/model-eval/flow");
  expect(host.querySelector(".me-chart--primary .me-chart-name")?.textContent).toBe("01Model B");
  expect(host.querySelectorAll("tbody tr")).toHaveLength(4);
  expect(host.textContent).toContain("满分 80"); expect(host.textContent).toContain("每轮账单 ↓");
  expect(host.textContent).toContain("¥1.71"); expect(host.textContent).not.toContain("单章成本");
  const a = [...host.querySelectorAll("tbody tr")].find(row => row.textContent?.includes("Model A"))!;
  expect(a.querySelectorAll("td")[1].textContent).toBe("—");
  expect(a.querySelector(".me-score-track i")?.getAttribute("style")).toContain("50%");
  expect(host.querySelector(".me-back")?.getAttribute("href")).toBe("/model-eval");
});
it("exposes a retry and directly loads the latest report on the independent route", async () => {
  api.list.mockRejectedValueOnce(new Error("暂时失败"));
  await render("/model-eval");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("暂时失败");
  await act(async () => host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  expect(host.querySelector(".me-latest .me-chart")).not.toBeNull();
  expect(api.detail).toHaveBeenCalledWith("flow", true);
});

it("renders latest charts from the directory without a second detail read and defers history", async () => {
  api.list.mockResolvedValue({ reports: [report, { ...report, slug: "old" }], latest: report });
  await render("/create?tianmo=eval");
  expect(api.detail).not.toHaveBeenCalled();
  expect(host.querySelectorAll(".me-latest .me-chart--primary li")).toHaveLength(4);
  const history = host.querySelector<HTMLDetailsElement>(".me-history-report")!;
  await act(async () => { history.querySelector("summary")!.click(); history.dispatchEvent(new Event("toggle")); });
  expect(api.detail).toHaveBeenCalledExactlyOnceWith("old", true);
});

it("keeps report methodology and counts once in the compact ranking card", async () => {
  const latest = { ...report, title: "天魔评测 · 同章纲正文 · 年代题材", metrics: { modelCount: 4, sampleCount: 12, ratingCount: 6 },
    summary: "天魔评测 第 01 期 · 同一章纲写正文 · 年代题材\n4 个主流模型 × 12 篇匿名正文 × 6 条有效评分，真人双盲打分，七维度拆解模型写作实力。" };
  api.list.mockResolvedValue({ reports: [latest], latest });
  await render("/create?tianmo=eval");
  const card = host.querySelector(".me-report-card")!;
  expect(card.querySelector("h1")?.textContent).toBe("同章纲正文 · 年代题材");
  expect(card.querySelector(".me-report-intro")?.textContent).toBe("真人双盲打分，七维度拆解模型写作实力。");
  expect(card.querySelector(".me-samples")?.textContent).toContain("6 有效评分");
  expect(card.querySelectorAll(".me-samples > span")).toHaveLength(3);
  expect(card.querySelectorAll(".me-chart--primary li")).toHaveLength(4);
  expect(host.querySelector(".me-leading, .me-report-summary, .me-latest-label")).toBeNull();
  const detail = host.querySelector<HTMLDetailsElement>(".me-model-detail")!;
  expect(detail.open).toBe(false);
  await act(async () => detail.querySelector("summary")!.click());
  expect(detail.open).toBe(true);
  expect(detail.querySelectorAll("tbody tr")).toHaveLength(4);
});

it("opens a legacy historical deep link below the latest and scales sub-dollar costs correctly", async () => {
  api.list.mockResolvedValue({ reports: [report, { ...report, slug: "old" }], crawledAt: "" });
  api.detail.mockImplementation(async (slug: string) => slug === "flow" ? { ...report, dims: [{ key: "total", label: "总评分", max: 10 }], models: [{ id: "a", name: "Model A", total: 8, cost: 0.074 }, { id: "b", name: "Model B", total: 7, cost: 0.037 }] } : report);
  await render("/create?tianmo=eval&evalReport=old");
  expect(host.querySelector<HTMLDetailsElement>(".me-history-report")?.open).toBe(true);
  expect(host.querySelector(".me-history .me-chart")).not.toBeNull();
  expect(host.querySelectorAll(".me-latest .me-chart--primary li")).toHaveLength(2);
  const cost = host.querySelector('.me-latest [aria-label="调用成本对比"]')!;
  expect(cost.textContent).toContain("$0.037");
  expect(cost.querySelector(".me-chart-fill")?.getAttribute("style")).toContain("50%");
});
