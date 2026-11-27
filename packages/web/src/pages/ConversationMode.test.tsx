import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConversationMode } from "./ConversationMode";
import { toolsFrom } from "../lib/workbench-chat";
import { emptyGeneralAgentState, receiveGeneralEvent } from "../lib/general-agent-state";
import { workflowInteraction, type PublicEvent } from "../lib/general-agent-contracts";
import type { AgentEvent, BookSession } from "../lib/api";

const fixture = vi.hoisted(() => ({ session: null as BookSession | null, sources: [] as ((event: AgentEvent) => void)[],awaiting:false,production:vi.fn() }));
vi.mock("../lib/api", async original => ({ ...await original<object>(), fetchSession: async () => fixture.session, fetchUserAgent: async () => null,
  AgentEventSource: class { constructor(callback: (event: AgentEvent) => void) { fixture.sources.push(callback); } connect() {} disconnect() {} },
}));

function projected() {
 let state=emptyGeneralAgentState("s"),seq=0;
 const add=(type:string,payload:unknown)=>{seq++;state=receiveGeneralEvent(state,{type,payload,sessionId:"s",runId:"archived",eventId:`e${seq}`,seq,createdAt:"2026-10-15T00:00:00Z"} as PublicEvent);};
 for (const message of fixture.session?.messages ?? []) {
  if(message.content) add("message",{messageId:message.id,role:message.role === "user" ? "user" : "assistant",parts:[{type:"text",text:message.content}],sender:{id:message.senderId,name:message.senderName},final:true});
  for(const tool of toolsFrom(message.toolExecutions)) add("tool",{callId:tool.id,name:tool.tool,label:tool.label ?? tool.tool,status:"succeeded"});
 }
 return state;
}
vi.mock("../hooks/use-general-agent",()=>({useGeneralAgent:()=>{const [state,setState]=useState(projected);return {state,connection:"connected",error:null,cancel:async()=>{},reconnect:()=>{},refresh:async()=>setState(projected())};}}));
vi.mock("../lib/general-agent-api",async original=>({...await original<object>(),adoptGeneralSession:async()=>({sessionId:"s"}),openAgentInteraction:async()=>({sessionId:"s"}),fetchAgentInteraction:async()=>workflowInteraction({kind:"book",id:"created-book"},fixture.awaiting ? {workflowId:"loop",version:4,status:"awaiting_review",currentStepId:"world"} : null,""),
 fetchGeneralToolReceipt:async(_s:string,_r:string,id:string)=>{const tool=fixture.session!.messages.flatMap(message=>toolsFrom(message.toolExecutions)).find(tool=>tool.id === id)!;return {callId:id,name:tool.tool,status:"succeeded",args:{...tool.args,agent:tool.agent},receipt:{content:[{type:"text",text:tool.result ?? ""}]}};}}));

vi.mock("../hooks/use-features", () => ({ useFeatureAllowed: () => false }));
vi.mock("../hooks/use-composer-data", () => ({ useComposerData: () => ({ skills: [], agents: [], genres: [], templates: [], installed: [], models: [] }), withInstalledSkills: (value: unknown) => value }));
vi.mock("../components/simulation/ProductionPanel", () => ({ ProductionPanel: (props:unknown) => {fixture.production(props);return null;} }));
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); fixture.sources = [];fixture.awaiting=false;fixture.production.mockClear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  fixture.session = { sessionId: "s", bookId: null, title: null, sessionKind: "book-create", messages: [
    { id: "author", role: "user", senderId: "other", senderName: "合作者", content: "补充方向", timestamp: 1 },
    { id: "intent", role: "assistant", content: "", timestamp: 2, toolExecutions: [{ id: "action", tool: "propose_action", args: { action: "create_book", title: "建书意图卡", instruction: "创作方向", createBook: { title: "测试小说" } } }] },
    { id: "tools", role: "assistant", content: "**完成审校**", timestamp: 3, toolExecutions: [{ id: "audit", tool: "sub_agent", agent: "auditor", label: "审校", result: "一致性通过", status: "completed" }] },
  ] };
});
it("opens the existing production drawer when the shared review action asks to view its body",async()=>{
  fixture.awaiting=true;
  await act(async()=>root.render(<MemoryRouter><ConversationMode sessionId="s" bookId="created-book"/></MemoryRouter>));
  expect(host.querySelector(".chat-shell")?.getAttribute("data-drawer")).toBe("none");
  await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent==="查看正文")!.click());
  expect(host.querySelector(".chat-shell")?.getAttribute("data-drawer")).toBe("prod");
  expect(fixture.production.mock.calls.at(-1)?.[0].reviewRequest).toBe(1);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
it("restores tool-only intent cards, real tool authors and other users in the six-member shared group; replay refreshes the same history", async () => {
  await act(async () => root.render(<MemoryRouter><ConversationMode sessionId="s" /></MemoryRouter>));
  expect(fixture.sources).toHaveLength(1);
  expect(host.querySelectorAll(".sim-chat-members .sim-chat-face")).toHaveLength(6);
  expect(host.querySelector(".conv-main")).toBeNull();
  expect(host.textContent).toContain("建书意图卡");
  expect(host.textContent).toContain("合作者");
  await act(async()=>{const details=[...host.querySelectorAll("details")].find(detail=>detail.querySelector("summary")?.textContent?.includes("审校"))!;details.open=true;details.dispatchEvent(new Event("toggle"));});
  expect(host.textContent).toContain("审校师");
  expect(host.querySelector(".sim-msg-bubble strong")?.textContent).toBe("完成审校");
  expect((host.querySelector(".conv-card-pos") as HTMLButtonElement).disabled).toBe(false);
  fixture.session = { ...fixture.session!, bookId: "created-book", messages: [...fixture.session!.messages, { id: "new", role: "assistant", senderName: "执笔师", senderId: "writer", content: "新增正文", timestamp: 4 }] };
  await act(async () => fixture.sources[0]({ type: "stream:resync", data: {} } as AgentEvent));
  await act(async () => root.render(<MemoryRouter><ConversationMode sessionId="s" bookId="created-book"/></MemoryRouter>));
  expect(host.textContent).toContain("新增正文");
  expect((host.querySelector(".conv-card-pos") as HTMLButtonElement).disabled).toBe(true);
  expect(host.textContent).toContain("已确认建书");
  expect(host.querySelectorAll(".conv-card")).toHaveLength(1);
});
