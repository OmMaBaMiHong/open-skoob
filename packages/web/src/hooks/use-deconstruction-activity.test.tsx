// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useDeconstructionActivity } from "./use-deconstruction-activity";

const execution = { id: "run-a", startedAt: "2026-10-21T00:00:00Z", status: "running" as const };

const streams = vi.hoisted(() => [] as Array<{ url: string; onopen?: () => void; close: () => void; listeners: Record<string, (event: unknown) => void> }>);
vi.mock("eventsource", () => ({ EventSource: class {
  onopen?: () => void;
  listeners: Record<string, (event: unknown) => void> = {};
  close = vi.fn();
  constructor(readonly url: string) { streams.push(this); }
  addEventListener(name: string, listener: (event: unknown) => void) { this.listeners[name] = listener; }
} }));
const frames = new Map<number, FrameRequestCallback>();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let nextFrame = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
});
afterEach(() => { streams.length = 0; frames.clear(); vi.unstubAllGlobals(); });
async function flushFrames() { await act(async () => { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback(0)); }); }

it("reconciles the task on connection and reconnection, then applies streamed activity", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"), root = createRoot(host), change = vi.fn();
  function View() { const activity = useDeconstructionActivity("book-a", change); return <div>{activity.log.map(row => row.label).join("|")}</div>; }
  try {
    await act(async () => root.render(<View />));
    await act(async () => streams[0]!.onopen?.());
    await flushFrames();
    expect(change).toHaveBeenCalledOnce();
    await act(async () => streams[0]!.listeners["deconstruction:activity"]!({ lastEventId: "12", data: JSON.stringify({ execution, label: "执行已暂停", at: "2026-10-21T00:00:00Z" }) }));
    expect(host.textContent).toContain("执行已暂停");
    await act(async () => streams[0]!.listeners["deconstruction:activity"]!({ lastEventId: "12", data: JSON.stringify({ execution, label: "执行已暂停", at: "2026-10-21T00:00:00Z" }) }));
    expect(host.textContent).toBe("执行已暂停");
    await act(async () => streams[0]!.onopen?.());
    await flushFrames();
    expect(change).toHaveBeenCalledTimes(2);
  } finally { await act(async () => root.unmount()); }
});

it("keeps every replayed log while reconciling the snapshot once per frame", async () => {
  const host = document.createElement("div"), root = createRoot(host), change = vi.fn();
  function View() { const activity = useDeconstructionActivity("book-a", change); return <div>{activity.log.map(row => row.label).join("|")}</div>; }
  try {
    await act(async () => root.render(<View />));
    await act(async () => {
      streams[0]!.onopen?.();
      for (let sequence = 1; sequence <= 50; sequence++) streams[0]!.listeners["deconstruction:activity"]!({ lastEventId: String(sequence), data: JSON.stringify({ execution, label: `进度${sequence}` }) });
    });
    expect(change).not.toHaveBeenCalled();
    expect(host.textContent?.split("|")).toHaveLength(50);
    await flushFrames();
    expect(change).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); }
});

it("starts another book with its own replay and never carries over the previous log or cursor", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"), root = createRoot(host);
  function View({ slug }: { slug: string }) { const activity = useDeconstructionActivity(slug); return <div>{activity.log.map(row => row.label).join("|")}</div>; }
  try {
    await act(async () => root.render(<View slug="book-a" />));
    await act(async () => streams[0]!.listeners["deconstruction:activity"]!({ lastEventId: "99", data: JSON.stringify({ execution, label: "甲书进度", at: "2026-10-21T00:00:00Z" }) }));
    await act(async () => root.render(<View slug="book-b" />));
    expect(streams[0]!.close).toHaveBeenCalledOnce();
    expect(streams[1]!.url).toContain("book-b/events?backfill=50");
    expect(streams[1]!.url).not.toContain("after=99");
    expect(host.textContent).not.toContain("甲书进度");
  } finally { await act(async () => root.unmount()); }
});

it("preserves structured source stage receipts and associates streamed counters with that stage", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  function View() { const activity = useDeconstructionActivity("book-a"); return <pre>{JSON.stringify(activity.log)}</pre>; }
  try {
    await act(async () => root.render(<View />));
    const publish = (event: string, sequence: number, data: Record<string, unknown>) => act(async () => streams[0]!.listeners[event]!({ lastEventId: String(sequence), data: JSON.stringify({ execution, ...data }) }));
    await publish("deconstruction:activity", 1, { label: "开始分析", stage: "chaptering", kind: "master.started" });
    await publish("deconstruction:llm", 2, { totalChars: 100, status: "streaming" });
    await publish("deconstruction:activity", 3, { label: "进度", detail: "157/318", kind: "stage.progress" });
    await publish("deconstruction:activity", 4, { label: "纪事师复核通过", stage: "chaptering", kind: "master.passed" });
    const lines = JSON.parse(host.textContent ?? "[]") as Array<{ id: string; stage?: string; activityKind?: string }>;
    expect(lines).toHaveLength(4);
    expect(lines.every(line => line.stage === "chaptering")).toBe(true);
    expect(lines[0]?.activityKind).toBe("master.started");
    expect(lines[2]?.activityKind).toBe("stage.progress");
    expect(lines[3]?.activityKind).toBe("master.passed");
    await publish("deconstruction:activity", 4, { label: "纪事师复核通过", stage: "chaptering", kind: "master.passed" });
    expect(JSON.parse(host.textContent ?? "[]")).toHaveLength(4);
  } finally { await act(async () => root.unmount()); }
});

it("preserves exact chapter receipts without treating counts or malformed metadata as chapter identities", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  function View() { const activity = useDeconstructionActivity("book-a"); return <pre>{JSON.stringify({ lines: activity.lines, log: activity.log })}</pre>; }
  try {
    await act(async () => root.render(<View />));
    const publish = (sequence: number, data: Record<string, unknown>) => act(async () => streams[0]!.listeners["deconstruction:activity"]!({ lastEventId: String(sequence), data: JSON.stringify({ execution, ...data }) }));
    await publish(1, { label: "开始分析", stage: "chaptering", kind: "chapter.analysis.started", chapterNumbers: [2, 9] });
    await publish(2, { label: "章纲已保存", stage: "chaptering", kind: "chapter.saved", chapterNumbers: [9] });
    await publish(3, { label: "普通进度保留", kind: "stage.progress", chapterNumbers: ["10", null] });
    const value = JSON.parse(host.textContent ?? "{}");
    expect(value.lines[0]).toMatchObject({ kind: "chapter.analysis.started", chapterNumbers: [2, 9] });
    expect(value.log[0]).toMatchObject({ activityKind: "chapter.analysis.started", chapterNumbers: [2, 9] });
    expect(value.log[1]).toMatchObject({ activityKind: "chapter.saved", chapterNumbers: [9] });
    expect(value.log[2].chapterNumbers).toBeUndefined();
    expect(value.log[2].label).toBe("普通进度保留");
  } finally { await act(async () => root.unmount()); }
});

it("uses the snapshot execution on reload and ignores unbound or older execution replays", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  const current = { id: "aaa-new", startedAt: "2026-10-21T00:10:00Z", status: "running" as const, operation: { label: "本次正在读取", at: "2026-10-21T00:10:01Z" } };
  function View() { const activity = useDeconstructionActivity("book-a", undefined, current); return <pre>{JSON.stringify({ execution: activity.execution, log: activity.log })}</pre>; }
  try {
    await act(async () => root.render(<View />));
    expect(host.textContent).toContain("本次正在读取");
    await act(async () => {
      streams[0]!.listeners["deconstruction:activity"]!({ lastEventId: "1", data: JSON.stringify({ label: "无身份旧日志" }) });
      streams[0]!.listeners["deconstruction:activity"]!({ lastEventId: "2", data: JSON.stringify({ execution: { ...execution, id: "zzz-old" }, label: "迟到的上一轮" }) });
      streams[0]!.listeners["deconstruction:llm"]!({ lastEventId: "3", data: JSON.stringify({ execution, totalChars: 999, status: "streaming" }) });
    });
    const value = JSON.parse(host.textContent ?? "{}");
    expect(value.execution.id).toBe(current.id);expect(value.log).toHaveLength(1);
    expect(host.textContent).not.toMatch(/无身份旧日志|迟到的上一轮|999/);
    await act(async () => streams[0]!.listeners["deconstruction:activity"]!({ lastEventId: "4", data: JSON.stringify({ execution: { id: "000-next", startedAt: "2026-10-21T00:20:00Z", status: "running" }, label: "更新一轮的操作", at: "2026-10-21T00:20:01Z" }) }));
    expect(JSON.parse(host.textContent ?? "{}").execution.id).toBe("000-next");
    expect(host.textContent).not.toContain("本次正在读取");
  } finally { await act(async () => root.unmount()); }
});

it("freezes a terminal execution and its failure reason against late running and llm events", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  const failed = { ...execution, status: "failed" as const, finishedAt: "2026-10-21T00:00:03Z", operation: { label: "连接失败", detail: "原始 ENOTFOUND 原因完整保留", at: "2026-10-21T00:00:03Z" } };
  function View() { const activity = useDeconstructionActivity("book-a", undefined, failed); return <pre>{JSON.stringify({ execution: activity.execution, log: activity.log })}</pre>; }
  try {
    await act(async () => root.render(<View />));
    await act(async () => {
      streams[0]!.listeners["deconstruction:activity"]!({ lastEventId: "5", data: JSON.stringify({ execution, label: "迟到的正在运行", at: "2026-10-21T00:00:04Z" }) });
      streams[0]!.listeners["deconstruction:llm"]!({ lastEventId: "6", data: JSON.stringify({ execution, totalChars: 999, status: "streaming" }) });
    });
    const value = JSON.parse(host.textContent ?? "{}");expect(value.execution.status).toBe("failed");
    expect(value.execution.operation.detail).toBe(failed.operation.detail);expect(value.log).toHaveLength(1);
    expect(host.textContent).not.toMatch(/迟到的正在运行|999/);
  } finally { await act(async () => root.unmount()); }
});

it("ignores malformed execution identity and still accepts the next valid execution", async () => {
  const host = document.createElement("div"), root = createRoot(host), change = vi.fn();
  function View() { const activity = useDeconstructionActivity("book-a", change); return <pre>{JSON.stringify({ execution: activity.execution, log: activity.log })}</pre>; }
  try {
    await act(async () => root.render(<View />));
    await act(async () => streams[0]!.listeners["deconstruction:activity"]!({ lastEventId: "1", data: JSON.stringify({ execution: { id: "broken" }, label: "身份字段不完整" }) }));
    await flushFrames();expect(change).toHaveBeenCalledOnce();
    expect(host.textContent).not.toContain("broken");
    await act(async () => streams[0]!.listeners["deconstruction:activity"]!({ lastEventId: "2", data: JSON.stringify({ execution, label: "合法执行" }) }));
    expect(JSON.parse(host.textContent ?? "{}").execution.id).toBe(execution.id);
    expect(host.textContent).toContain("合法执行");
  } finally { await act(async () => root.unmount()); }
});

it("keeps the settled failure operation when lock release follows a running-context failure event", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  function View() { const activity = useDeconstructionActivity("book-a"); return <pre>{JSON.stringify({ execution: activity.execution, log: activity.log })}</pre>; }
  const operation = { label: "脉络师执行中断", detail: "ENOTFOUND 原始网络错误", at: "2026-10-21T00:00:02Z", kind: "run.failed" };
  try {
    await act(async () => root.render(<View />));
    await act(async () => streams[0]!.listeners["deconstruction:activity"]!({ lastEventId: "1", data: JSON.stringify({ execution, label: operation.label, detail: operation.detail, at: operation.at, kind: "run.failed" }) }));
    await act(async () => streams[0]!.listeners["deconstruction:activity"]!({ lastEventId: "2", data: JSON.stringify({ execution: { ...execution, status: "failed", operation }, label: "执行已退出", at: "2026-10-21T00:00:03Z", kind: "run.released" }) }));
    const value = JSON.parse(host.textContent ?? "{}");expect(value.execution.status).toBe("failed");
    expect(value.execution.operation).toEqual(operation);expect(value.log.at(-1)).toMatchObject({ label: operation.label, detail: operation.detail, level: "error" });
    expect(host.textContent).not.toContain("执行已退出");
  } finally { await act(async () => root.unmount()); }
});

it("keeps a newer running snapshot operation through older same-execution replay and accepts later or tied-time new events", async () => {
  const host = document.createElement("div"), root = createRoot(host), change = vi.fn();
  const current = { ...execution, operation: { label: "快照当前动作", at: "2026-10-21T00:10:00Z" } };
  function View() { const activity = useDeconstructionActivity("book-a", change, current); return <pre>{JSON.stringify({ execution: activity.execution, log: activity.log, sequence: activity.sequence })}</pre>; }
  const publish = (type: string, id: number, data: Record<string, unknown>) => act(async () => streams[0]!.listeners[type]!({ lastEventId: String(id), data: JSON.stringify({ execution, ...data }) }));
  try {
    await act(async () => root.render(<View />));
    await publish("deconstruction:activity", 10, { label: "回放旧动作", at: "2026-10-21T00:09:00Z" });
    await publish("deconstruction:llm", 11, { totalChars: 777, status: "streaming", at: "2026-10-21T00:09:30Z" });
    await flushFrames();expect(change).toHaveBeenCalledOnce();
    const replayed = JSON.parse(host.textContent ?? "{}");
    expect(replayed.execution.operation.label).toBe("快照当前动作");expect(replayed.log).toHaveLength(1);expect(replayed.sequence).toBe(11);
    expect(host.textContent).not.toMatch(/回放旧动作|777/);
    await publish("deconstruction:activity", 12, { label: "同时间的新动作", at: current.operation.at });
    expect(JSON.parse(host.textContent ?? "{}").execution.operation.label).toBe("同时间的新动作");
    await publish("deconstruction:activity", 13, { label: "后续新动作", at: "2026-10-21T00:11:00Z" });
    await publish("deconstruction:activity", 12, { label: "迟到的旧序号", at: "2026-10-21T00:12:00Z" });
    expect(JSON.parse(host.textContent ?? "{}").execution.operation.label).toBe("后续新动作");
  } finally { await act(async () => root.unmount()); }
});
