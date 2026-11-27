// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DeconstructionConversation } from "./DeconstructionChat";
import { emptyGeneralAgentState, receiveGeneralEvent } from "../../lib/general-agent-state";
import type { PublicEvent } from "../../lib/general-agent-contracts";
import type { DeconstructionExecution } from "../../lib/api";
import type { AgentConversationController } from "../../hooks/use-agent-conversation";
import { fetchGeneralToolReceipt } from "../../lib/general-agent-api";

vi.mock("./GeneralComposer", () => ({ GeneralComposer: () => <div className="cp-box"><textarea defaultValue="作者尚未发送的草稿" /><span>deepseek-flash</span></div> }));
vi.mock("../../lib/official-personas", () => ({ fetchOfficialPersonas: async () => ({ personas: [] }) }));
vi.mock("../../lib/general-agent-api", () => ({ fetchGeneralToolReceipt: vi.fn(async () => ({ callId: "new-call", name: "deconstruction", status: "failed", receipt: { content: [{ type: "text", text: "原始失败完整回执" }] } })) }));

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 1); vi.stubGlobal("cancelAnimationFrame", vi.fn());
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
function controller(): AgentConversationController {
  let state = emptyGeneralAgentState("session");
  const events = [
    { type: "message", runId: "old-run", payload: { messageId: "ask", role: "user", parts: [{ type: "text", text: "再拆10章" }] }, createdAt: "2026-10-21T00:00:01Z" },
    { type: "tool", runId: "old-run", payload: { callId: "old-call", name: "deconstruction", label: "上次拆书", status: "failed", summary: "上次失败，原成果保留" }, createdAt: "2026-10-21T00:00:02Z" },
    { type: "tool", runId: "new-run", payload: { callId: "new-call", name: "tianwang_resume_deconstruction", label: "本次续拆", status: "succeeded", summary: "真实派发回执" }, createdAt: "2026-10-21T00:00:03Z" },
    { type: "message", runId: "later-run", payload: { messageId: "reply", role: "assistant", parts: [{ type: "text", text: "正常回复完整显示" }], final: true }, createdAt: "2026-10-21T00:00:05Z" },
  ];
  events.forEach((event, index) => { state = receiveGeneralEvent(state, { ...event, eventId: `e${index}`, seq: index + 1, sessionId: "session" } as PublicEvent); });
  return { scope: "source:book", sessionId: "session", state, runs: [], resources: [], connection: "connected", reviewReady: true, ready: vi.fn(), sent: vi.fn(), controlReady: vi.fn() } as unknown as AgentConversationController;
}
const execution: DeconstructionExecution = { id: "cost-2", startedAt: "2026-10-21T00:00:04Z", status: "running", origin: { sessionId: "session", runId: "new-run", callId: "new-call" }, operation: { label: "正在读取第158章原文…", at: "2026-10-21T00:00:04Z" } };

it("keeps the single live action at its exact General tool and preserves complete replies, receipts and drafts", async () => {
  const conversation = controller();
  const render = (current: DeconstructionExecution) => act(async () => root.render(<DeconstructionConversation sourceId="book" title="原书" conversation={conversation} execution={current} activityLog={[{ id: current.id, at: 1, kind: "activity", label: current.operation!.label }]} />));
  await render(execution);
  const old = host.querySelector('[data-call-id="old-call"]')!, current = host.querySelector<HTMLDetailsElement>('[data-call-id="new-call"]')!;
  expect(old.textContent).toContain("上次失败，原成果保留"); expect(old.querySelector(".dca-log")).toBeNull();
  expect(current.querySelectorAll(".dca-line")).toHaveLength(1); expect(current.querySelector(".dca-line.is-running")).not.toBeNull();
  expect(host.querySelectorAll(".dca-line")).toHaveLength(1); expect(host.querySelector(".cp-box .dca-log")).toBeNull();
  expect(host.querySelector('[role="dialog"]')).toBeNull(); expect(host.textContent).toContain("正常回复完整显示");
  const input = host.querySelector("textarea");
  await render({ ...execution, operation: { label: "正在保存第158章章纲…", at: "2026-10-21T00:00:06Z" } });
  expect(host.querySelector("textarea")).toBe(input); expect(input!.value).toBe("作者尚未发送的草稿");
  expect(current.querySelector("summary")?.textContent).toContain("正在保存第158章章纲…");
  await act(async () => { current.open = true; current.dispatchEvent(new Event("toggle")); });
  expect(fetchGeneralToolReceipt).toHaveBeenCalledWith("session", "new-run", "new-call", expect.any(AbortSignal));
  expect(current.textContent).toContain("原始失败完整回执");
});

it("inserts an unbound REST execution as its own chronological operation and never reuses the old failed receipt", async () => {
  const conversation = controller(), rest = { ...execution, origin: undefined };
  await act(async () => root.render(<DeconstructionConversation sourceId="book" title="原书" conversation={conversation} execution={rest} activityLog={[{ id: rest.id, at: 1, kind: "activity", label: rest.operation!.label }]} />));
  const row = host.querySelector(`[data-execution-id="${rest.id}"]`)!;
  expect(row).not.toBeNull(); expect(row.querySelectorAll(".dca-line")).toHaveLength(1);
  expect(host.querySelector('[data-call-id="new-call"] .dca-log')).toBeNull();
  const text = host.querySelector(".agent-interaction-messages")!.textContent!;
  expect(text.indexOf("上次失败")).toBeLessThan(text.indexOf(rest.operation!.label));
  expect(text.indexOf(rest.operation!.label)).toBeLessThan(text.indexOf("正常回复完整显示"));
  const failed: DeconstructionExecution = { ...rest, status: "failed", operation: { label: "拆书中断", detail: "ENOTFOUND 完整失败原因；已有成果全部保留。", at: "2026-10-21T00:00:07Z" } };
  await act(async () => root.render(<DeconstructionConversation sourceId="book" title="原书" conversation={conversation} execution={failed} activityLog={[{ id: failed.id, at: 2, kind: "activity", level: "error", label: failed.operation!.label, detail: failed.operation!.detail }]} />));
  expect(row.querySelector(".is-running")).toBeNull();
  const details = row.querySelector("details")!; await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
  expect(row.querySelector('[role="alert"]')?.textContent).toContain(failed.operation!.detail);
  expect(host.querySelector('[data-call-id="old-call"]')?.textContent).toContain("上次失败，原成果保留");
});

it("keeps an execution independently visible until its exact origin tool is available without guessing a previous tool", async () => {
  await act(async () => root.render(<DeconstructionConversation sourceId="book" title="原书" conversation={controller()} execution={{ ...execution, origin: { ...execution.origin!, sessionId: "another-session" } }} activityLog={[{ id: "private", at: 1, kind: "activity", label: "不得误挂的日志" }]} />));
  expect(host.querySelector(`[data-execution-id="${execution.id}"] .dca-log`)).not.toBeNull();
  expect(host.querySelector('[data-call-id="old-call"] .dca-log')).toBeNull();expect(host.querySelector('[data-call-id="new-call"] .dca-log')).toBeNull();
});

it("keeps the complete source failure accessible even when the last stored operation is only a stage label", async () => {
  const failed = { ...execution, status: "failed" as const, operation: { label: "正在整理故事骨架", at: "2026-10-21T00:00:04Z" } };
  await act(async () => root.render(<DeconstructionConversation sourceId="book" title="原书" conversation={controller()} execution={failed} failureDetail="完整 ENOTFOUND 原始原因" />));
  const tool = host.querySelector<HTMLDetailsElement>('[data-call-id="new-call"]')!;
  expect(tool.querySelector('[role="alert"]')?.textContent).toBe("完整 ENOTFOUND 原始原因");
  expect(tool.querySelector(".is-running")).toBeNull();
});

it("moves the same execution from its independent line into the exact tool after history loads", async () => {
  const conversation = controller(), tool = conversation.state!.tools["new-run:new-call"]!;
  delete conversation.state!.tools["new-run:new-call"];
  const render = () => act(async () => root.render(<DeconstructionConversation sourceId="book" title="原书" conversation={conversation} execution={execution} />));
  await render();expect(host.querySelector(`[data-execution-id="${execution.id}"] .dca-line`)).not.toBeNull();
  conversation.state!.tools["new-run:new-call"] = tool;
  await render();expect(host.querySelector('[data-execution-id]')).toBeNull();
  expect(host.querySelectorAll('[data-call-id="new-call"] .dca-line')).toHaveLength(1);
  expect(host.querySelector('[data-call-id="old-call"] .dca-line')).toBeNull();
});

it("stops the running dot when the live business snapshot is stopped even if the cost ledger remains running", async () => {
  const conversation = controller();
  const render = (running: boolean) => act(async () => root.render(<DeconstructionConversation sourceId="book" title="原书" conversation={conversation} execution={execution} taskRunning={running} />));
  await render(false);expect(host.querySelector(".dca-line.is-running")).toBeNull();
  await render(true);expect(host.querySelector(".dca-line.is-running")).not.toBeNull();
});
