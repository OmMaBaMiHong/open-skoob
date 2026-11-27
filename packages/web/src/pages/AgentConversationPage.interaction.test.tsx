// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentConversationPage } from "./AgentConversationPage";
import { DeconstructionSessionPage } from "./DeconstructionSessionPage";
import { DeconstructionChat } from "../components/agent/DeconstructionChat";
import { emptyGeneralAgentState, receiveGeneralEvent, type GeneralAgentState } from "../lib/general-agent-state";
import type { GeneralSessionSnapshot, PublicEvent, PublicEventData } from "../lib/general-agent-contracts";
import type { ComposerPersona } from "../hooks/use-composer-personas";

const fixture = vi.hoisted(() => ({ state: null as GeneralAgentState | null, snapshot: null as GeneralSessionSnapshot | null, directory: [] as ComposerPersona[] }));
vi.mock("../hooks/use-composer-personas", async original => ({ ...await original<object>(), useComposerPersonas: () => ({ items: fixture.directory, loading: false, error: null }) }));
vi.mock("../hooks/use-general-agent", () => ({ useGeneralAgent: () => ({ state: fixture.state, connection: "connected", error: null, refresh: async () => {}, cancel: async () => {}, reconnect: () => {} }) }));
vi.mock("../components/agent/GeneralComposer", () => ({ GeneralComposer: (props: { transport?: { key: string } }) => <output data-composer-key={props.transport?.key} /> }));
vi.mock("../components/agent/AgentOnboarding", () => ({ AgentOnboarding: () => null }));
vi.mock("../lib/official-personas", () => ({ fetchOfficialPersonas: async () => ({ personas: [] }), ENGINE_NAMES: {} }));
vi.mock("../lib/general-agent-api", async original => ({ ...await original<object>(), openDeconstructionConversation: async () => ({ sessionId: "session" }), fetchGeneralSnapshot: async () => fixture.snapshot }));

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  fixture.state = emptyGeneralAgentState("session");
  fixture.directory = [];
  fixture.snapshot = null; sessionStorage.clear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});

it("shows the selected advisor identity while preserving an explicit official persona", async () => {
  fixture.directory = [{ name: "狗头军师", summary: "关系咨询与策略判断", advisor: true, kind: "role", evolution: { stage: 3, missing: [] }, skillAssetIds: ["42"], ref: { kind: "template-resource", id: "template-resource:84:2" } }];
  fixture.state!.inputs = [{ messageId: "selected", sessionId: "session", state: "applied", parts: [{ type: "text", text: "讨论关系" }],
    model: { service: "chosen", model: "model" }, creationStrategy: "coding", selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [fixture.directory[0]!.ref] }];
  await render("conversation"); expect(host.querySelector("h1")?.textContent).toBe("狗头军师");
  expect(host.textContent).toContain("关系咨询与策略判断");
  fixture.state!.inputs[0]!.officialPersonaId = "zhushen";
  await render("conversation"); expect(host.querySelector("h1")?.textContent).toBe("主神·阿伟");
});
it("uses the recorded Bot identity for an existing conversation without consulting current activation", async () => {
  fixture.state!.inputs = [{
    messageId: "selected", sessionId: "session", state: "applied", parts: [{ type: "text", text: "讨论分镜" }],
    model: { service: "chosen", model: "model" }, creationStrategy: "fast",
    selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [],
    soulBot: { subjectId: "2", name: "原来的分镜伙伴", sequenceId: "terminator", sequenceVersion: 1, stageLabel: "终结者（Bot）" },
  }];
  await render("conversation");
  expect(host.querySelector("h1")?.textContent).toBe("原来的分镜伙伴");
  expect(host.querySelector(".ga-persona-heading")?.textContent).toContain("终结者（Bot）");
  expect(host.querySelector(".ga-welcome")).toBeNull();
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
function append(data: PublicEventData) {
  const seq = fixture.state!.cursor + 1;
  fixture.state = receiveGeneralEvent(fixture.state!, { ...data, sessionId: "session", runId: "run", eventId: `event-${seq}`, seq, createdAt: "2026-09-22T00:00:00Z" } as PublicEvent);
}
const onProgress = vi.fn();

it("does not reload book details for model activity updates in the deconstruction chat", async () => {
  append({ type: "status", payload: { status: "running", summary: "正在等待模型响应" } });
  await render("deconstruction");
  const initial = onProgress.mock.calls.length;
  append({ type: "status", payload: { status: "running", summary: "模型正在思考 · 已接收 17 字" } });
  await render("deconstruction");
  expect(host.querySelector(".execution-pulse-text")?.textContent).toBe("模型正在思考 · 已接收 17 字");
  expect(onProgress.mock.calls.length).toBe(initial);
  append({ type: "tool", payload: { callId: "call", name: "read_attachment", label: "读取材料", status: "succeeded", summary: "读取完成" } });
  await render("deconstruction");
  expect(onProgress.mock.calls.length).toBe(initial + 1);
});

it.each(["conversation", "deconstruction"])("updates the shared %s activity line when newer business progress arrives", async surface => {
  append({ type: "status", payload: { status: "running", summary: "正在等待模型响应" } });
  await render(surface);
  expect(host.querySelector(".execution-pulse-text")?.textContent).toBe("正在等待模型响应");
  append({ type: "tool", payload: { callId: "call", name: "read_attachment", label: "读取材料", status: "succeeded", summary: "读取完成" } });
  append({ type: "status", payload: { status: "waiting_external", summary: "正在拆书：入库师 3/1492" } });
  await render(surface);
  expect(host.querySelectorAll(".execution-pulse-text")).toHaveLength(1);
  expect(host.querySelector(".execution-pulse-text")?.textContent).toBe("正在拆书：入库师 3/1492");
  append({ type: "message", payload: { messageId: "reply", role: "assistant", parts: [{ type: "text", text: "分析原文" }], final: false } });
  await render(surface);
  expect(host.querySelector(".execution-pulse-text")?.textContent).toBe("正在输出回复 · 已输出 4 字");
  append({ type: "status", payload: { status: "succeeded", summary: "已完成" } });
  await render(surface);
  expect(host.querySelector(".execution-pulse.is-running")).toBeNull();
});
function LocationProbe() {
  const location = useLocation();
  return <output data-location={location.pathname}>{JSON.stringify(location.state)}</output>;
}
async function render(surface: string) {
  await act(async () => root.render(<MemoryRouter initialEntries={[surface === "preparation" ? "/deconstruction/session/session" : "/agent/session"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
    <LocationProbe />
    {surface === "conversation" ? <Routes><Route path="/agent/:sessionId" element={<AgentConversationPage />} /><Route path="*" element={null} /></Routes>
      : surface === "preparation" ? <Routes><Route path="/deconstruction/session/:sessionId" element={<DeconstructionSessionPage />} /><Route path="*" element={null} /></Routes>
      : <DeconstructionChat sourceId="source" title="测试书籍" onProgress={onProgress} />}
  </MemoryRouter>));
}

it.each(["conversation", "preparation"])("keeps %s on its entry surface while streaming and opens only the confirmed book", async surface => {
  const entry = surface === "preparation" ? "/deconstruction/session/session" : "/agent/session";
  append({ type: "status", payload: { status: "running", summary: "正在理解拆书要求" } });
  append({ type: "message", payload: { messageId: "reply", role: "assistant", parts: [{ type: "text", text: "我来拆解这本书" }], final: false } });
  await render(surface);
  expect(host.querySelector("[data-location]")?.getAttribute("data-location")).toBe(entry);
  expect(host.textContent).toContain("我来拆解这本书");
  if (surface === "preparation") expect(host.querySelector("h1")?.textContent).toBe("拆书工作台");
  append({ type: "tool", payload: { callId: "decon", name: "tianwang_deconstruct_source", label: "拆书", status: "executing" } });
  await render(surface);
  expect(host.querySelector("[data-location]")?.getAttribute("data-location")).toBe(entry);
  append({ type: "tool", payload: { callId: "decon", name: "tianwang_deconstruct_source", label: "拆书", status: "succeeded", destination: { kind: "deconstruction", sourceId: "actual-book" } } });
  await render(surface);
  expect(host.querySelector("[data-location]")?.getAttribute("data-location")).toBe("/deconstruction/actual-book");
});

it("restores an interrupted preparation and its output without submitting another task", async () => {
  append({ type: "message", payload: { messageId: "reply", role: "assistant", parts: [{ type: "text", text: "已经读完目录，保留此次拆解范围" }], final: true } });
  append({ type: "status", payload: { status: "interrupted", summary: "等待恢复" } });
  await render("preparation");
  await act(async () => root.unmount()); root = createRoot(host);
  await render("preparation");
  expect(host.textContent).toContain("已经读完目录，保留此次拆解范围");
  expect(host.textContent).toContain("等待恢复");
  expect(host.querySelector("[data-location]")?.getAttribute("data-location")).toBe("/deconstruction/session/session");
});

it("restores the confirmed book after a later external completion omits its destination", async () => {
  append({ type: "tool", payload: { callId: "decon", name: "tianwang_deconstruct_source", label: "拆书", status: "executing" } });
  append({ type: "tool", payload: { callId: "decon", name: "tianwang_deconstruct_source", label: "拆书", status: "succeeded", destination: { kind: "deconstruction", sourceId: "saved-book" } } });
  append({ type: "tool", payload: { callId: "decon", name: "deconstruction", label: "拆书", status: "succeeded" } });
  await render("preparation");
  expect(host.querySelector("[data-location]")?.getAttribute("data-location")).toBe("/deconstruction/saved-book");
});

it.each(["conversation", "deconstruction"])("renders %s tool updates between the explanation and final answer without duplicate records", async surface => {
  append({ type: "status", payload: { status: "running", summary: "正在处理" } });
  append({ type: "message", payload: { messageId: "explanation", role: "assistant", parts: [{ type: "text", text: "先读取指定材料" }], final: false } });
  append({ type: "tool", payload: { callId: "call", name: "read_attachment", label: "读取指定材料", status: "executing" } });
  append({ type: "message", payload: { messageId: "answer", role: "assistant", parts: [{ type: "text", text: "保留已验证的分析结论" }], final: true } });
  await render(surface);
  append({ type: "tool", payload: { callId: "call", name: "read_attachment", label: "读取指定材料", status: "failed", summary: "材料暂不可读取" } });
  await render(surface);
  const text = host.textContent!;
  expect(text.indexOf("先读取指定材料")).toBeLessThan(text.indexOf("材料暂不可读取"));
  expect(text.indexOf("材料暂不可读取")).toBeLessThan(text.indexOf("保留已验证的分析结论"));
  expect(Array.from(host.querySelectorAll("details")).filter(item => item.textContent?.includes("材料暂不可读取"))).toHaveLength(1);
  expect(text).toContain("读取指定材料 · 失败");
});

it.each(["conversation", "deconstruction"])("shows a cancelled unconsumed input in %s instead of waiting for application", async surface => {
  append({ type: "message", payload: { messageId: "input", role: "user", parts: [{ type: "text", text: "补充要求" }] } });
  append({ type: "status", payload: { status: "cancelled", summary: "已停止" } });
  await render(surface);
  const message = host.querySelector(".ga-message.is-user")!;
  expect(message.textContent).toContain("已取消，未应用");
  expect(message.textContent).not.toContain("等待应用");
});

it.each(["conversation", "deconstruction"])("shows delegated research in the existing %s timeline using its business label", async surface => {
  append({ type: "message", payload: { messageId: "request", role: "user", parts: [{ type: "text", text: "帮我核对人物与伏笔，再继续原任务" }] } });
  append({ type: "status", payload: { status: "waiting_external", summary: "资料核对中" } });
  append({ type: "tool", payload: { callId: "research", name: "delegate_task", label: "资料核对", status: "executing" } });
  await render(surface);
  expect(host.textContent).toContain("资料核对 · 执行中");
  append({ type: "tool", payload: { callId: "research", name: "agent_subtask", label: "资料核对", status: "succeeded", summary: "资料核对完成，继续原任务" } });
  append({ type: "tool", payload: { callId: "original", name: "read_attachment", label: "读取指定材料", status: "executing" } });
  append({ type: "message", payload: { messageId: "answer", role: "assistant", parts: [{ type: "text", text: "已带回核对依据，继续处理原材料" }], final: true } });
  await render(surface);
  const text = host.textContent!;
  expect(text.match(/资料核对 · 完成/gu)).toHaveLength(1);
  expect(text).toContain("读取指定材料 · 执行中");
  expect(text.indexOf("资料核对 · 完成")).toBeLessThan(text.indexOf("已带回核对依据"));
  expect(text).not.toMatch(/OMP|oh-my-pi|delegate_task|agent_subtask/iu);
  expect(host.querySelector("[data-location]")?.getAttribute("data-location")).toBe("/agent/session");
});

it.each([
  { mode: "guided", path: "/workbench" },
  { mode: "conversation", path: "/conversation" },
] as const)("keeps the original $mode writing destination after delegated research", async ({ mode, path }) => {
  const instruction = "写一本都市悬疑，主角是失忆法医，先帮我规划";
  fixture.snapshot = { sessionId: "session", sessionKind: "general", cursor: 0, runs: [], events: [], artifacts: [], attachments: [], messages: [{
    messageId: "creation-input", sessionId: "session", state: "applied", parts: [{ type: "text", text: instruction }],
    model: { service: "chosen-service", model: "chosen-model" }, creationMode: mode, creationStrategy: "simulate",
    selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [],
  }] };
  append({ type: "tool", payload: { callId: "research", name: "agent_subtask", label: "资料核对", status: "succeeded" } });
  await render("conversation");
  expect(host.querySelector("[data-location]")?.getAttribute("data-location")).toBe("/agent/session");
  append({ type: "tool", payload: { callId: "creation", name: "open_novel_creation", label: "打开小说创作", status: "succeeded",
    destination: { kind: "creation", messageId: "creation-input", instruction, mode } } });
  await render("conversation");
  const location = host.querySelector("[data-location]")!;
  expect(location.getAttribute("data-location")).toBe(path);
  expect(JSON.parse(location.textContent!)).toMatchObject({ instruction, mode, strategy: "simulate",
    initialInput: { text: instruction, model: { service: "chosen-service", id: "chosen-model" } } });
});

it("keeps the original deconstruction report destination after delegated research", async () => {
  append({ type: "tool", payload: { callId: "research", name: "agent_subtask", label: "资料核对", status: "succeeded" } });
  await render("conversation");
  append({ type: "tool", payload: { callId: "deconstruct", name: "tianwang_deconstruct_source", label: "拆解书籍", status: "succeeded",
    destination: { kind: "deconstruction", sourceId: "original-book" } } });
  await render("conversation");
  expect(host.querySelector("[data-location]")?.getAttribute("data-location")).toBe("/deconstruction/original-book");
});

it.each(["guided", "conversation"] as const)("opens the confirmed %s book directly without drafting the intent twice", async mode => {
  append({ type: "tool", payload: { callId: "confirmed", name: "start_novel_creation", label: "启动创作", status: "succeeded",
    destination: { kind:"creation",bookId:"real-book",messageId:"approved",instruction:"已确认方向",mode } } });
  await render("conversation");
  expect(host.querySelector("[data-location]")?.getAttribute("data-location")).toBe(`/${mode === "guided" ? "workbench" : "conversation"}/real-book`);
});

it("gives successive new chats independent draft scopes instead of using the home draft", async () => {
  function NextChat() { const navigate = useNavigate(); return <button data-next onClick={() => navigate("/agent")}>新会话</button>; }
  await act(async () => root.render(<MemoryRouter initialEntries={["/agent"]}><NextChat /><Routes><Route path="/agent" element={<AgentConversationPage />} /></Routes></MemoryRouter>));
  const first = host.querySelector("[data-composer-key]")?.getAttribute("data-composer-key");
  expect(first).toMatch(/^agent:new:/);
  await act(async () => host.querySelector<HTMLButtonElement>("[data-next]")!.click());
  const second = host.querySelector("[data-composer-key]")?.getAttribute("data-composer-key");
  expect(second).toMatch(/^agent:new:/);
  expect(second).not.toBe(first);
});
