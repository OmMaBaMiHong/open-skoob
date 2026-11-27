// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DeconstructionActivityLog, deconstructionCurrentProcess } from "./DeconstructionActivityLog";
import type { DeconstructionProcessLines } from "../../hooks/use-deconstruction-activity";

it("renders only the latest operation and keeps retained history out of the visible log", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"), root = createRoot(host);
  const prior = Array.from({ length: 9 }, (_, index) => ({ id: `old-${index}`, at: index, kind: "activity" as const, label: `历史过程${index}` }));
  const lines: DeconstructionProcessLines = Object.freeze([...prior,
    { id: "current", at: 10, kind: "activity" as const, label: "正在整理本章产物", stage: "chaptering", activityKind: "activity" },
  ].map(line => Object.freeze(line)));
  const retained = JSON.stringify(lines);
  try {
    await act(async () => root.render(<DeconstructionActivityLog lines={lines} running />));
    expect(host.querySelectorAll(".dca-line")).toHaveLength(1);
    expect(host.querySelectorAll(".is-current.is-running")).toHaveLength(1);
    expect(host.textContent).toContain("正在整理本章产物");
    expect(host.textContent).not.toContain("历史过程");
    expect(host.textContent).not.toMatch(/执行记录|条日志|耗时/);
    expect(JSON.stringify(lines)).toBe(retained);
    expect(lines).toHaveLength(10);
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});

it("replaces the same visible line when a new activity arrives", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"), root = createRoot(host);
  const first = { id: "first", at: 1, kind: "activity" as const, label: "正在读取原文", stage: "chaptering", activityKind: "activity" };
  try {
    await act(async () => root.render(<DeconstructionActivityLog lines={[first]} running />));
    const current = host.querySelector(".dca-line");
    await act(async () => root.render(<DeconstructionActivityLog lines={[first, { id: "second", at: 2, kind: "activity", label: "正在整理本章产物", stage: "chaptering", activityKind: "activity" }]} running />));
    expect(host.querySelectorAll(".dca-line")).toHaveLength(1);
    expect(host.querySelector(".dca-line")).toBe(current);
    expect(host.textContent).toContain("正在整理本章产物");
    expect(host.textContent).not.toContain("正在读取原文");
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});

it("updates model and chapter counters within the one current operation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"), root = createRoot(host);
  const lines: DeconstructionProcessLines = [
    { id: "start", at: 10, kind: "activity", label: "正在分析第157章", stage: "chaptering", activityKind: "activity" },
    { id: "model", at: 11, kind: "llm", label: "模型输出", detail: "已输出100字符", stage: "chaptering" },
    { id: "progress", at: 12, kind: "activity", label: "进度", detail: "157/318", stage: "chaptering", activityKind: "stage.progress" },
  ];
  try {
    await act(async () => root.render(<DeconstructionActivityLog lines={lines} running />));
    expect(host.querySelectorAll(".dca-line")).toHaveLength(1);
    expect(host.querySelectorAll(".is-running")).toHaveLength(1);
    expect(host.querySelectorAll(".is-done")).toHaveLength(0);
    const current = host.querySelector(".is-current")!;
    expect(current.textContent).toContain("正在分析第157章");
    expect(current.textContent).toContain("157/318");
    expect(current.textContent).toContain("已输出100字符");
    expect(current.querySelectorAll(".dca-label")).toHaveLength(1);
    expect(current.querySelector(".dca-label")?.textContent).toBe("正在分析第157章");
    await act(async () => root.render(<DeconstructionActivityLog lines={[...lines, { id: "model2", at: 13, kind: "llm", label: "模型输出", detail: "已输出200字符", stage: "chaptering" }]} running />));
    expect(host.querySelector(".is-current")).toBe(current);
    expect(current.textContent).toContain("已输出200字符");
    expect(current.textContent).not.toContain("已输出100字符");
    expect(host.querySelectorAll(".dca-line")).toHaveLength(1);
    await act(async () => root.render(<DeconstructionActivityLog lines={lines} running={false} />));
    expect(host.querySelector(".is-running")).toBeNull();
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});

it("projects one current record without mutating the history or guessing success from wording", () => {
  const start = { id: "start", at: 1, kind: "activity" as const, label: "读取原文", stage: "chaptering", activityKind: "master.started" };
  const lines: DeconstructionProcessLines = Object.freeze([Object.freeze(start), Object.freeze({ id: "pass", at: 2, kind: "activity", label: "纪事师复核通过", stage: "chaptering", activityKind: "master.passed" })]);
  const retained = JSON.stringify(lines);
  expect(deconstructionCurrentProcess(lines)).toMatchObject({ id: "pass", label: "纪事师复核通过", activityKind: "master.passed" });
  expect(JSON.stringify(lines)).toBe(retained);
  expect(deconstructionCurrentProcess([{ ...start, activityKind: undefined, label: "完成字样也不猜状态" }])?.done).toBeUndefined();
  const current = deconstructionCurrentProcess([
    { id: "llm1", at: 1, kind: "llm", label: "模型输出", detail: "已输出100字符" },
    { id: "llm2", at: 2, kind: "llm", label: "模型输出", detail: "已输出200字符" },
  ]);
  expect(current).toMatchObject({ detail: "已输出200字符" });
  expect(current?.modelProgress).toBeUndefined();
  expect(deconstructionCurrentProcess([])).toBeUndefined();
});

it.each(["run.paused", "run.failed", "run.succeeded", "master.gate-failed", "master.passed"])("does not animate after %s even before the snapshot catches up", async activityKind => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<DeconstructionActivityLog running lines={[
      { id: "old", at: 1, kind: "activity", label: "旧过程", activityKind: "activity" },
      { id: "terminal", at: 2, kind: "activity", label: "后端真实状态", activityKind },
    ]} />));
    expect(host.querySelectorAll(".dca-line")).toHaveLength(1);
    expect(host.textContent).not.toContain("旧过程");
    expect(host.querySelector(".is-running")).toBeNull();
    expect(Boolean(host.querySelector(".is-error"))).toBe(["run.failed", "master.gate-failed"].includes(activityKind));
    expect(Boolean(host.querySelector(".is-done"))).toBe(["run.succeeded", "master.passed"].includes(activityKind));
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});
