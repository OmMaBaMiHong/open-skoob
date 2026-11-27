import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAgentConversation } from "../../hooks/use-agent-conversation";
import { emptyGeneralAgentState, receiveGeneralEvent } from "../../lib/general-agent-state";
import type { PublicEvent } from "../../lib/general-agent-contracts";
import { sendGeneralMessage } from "../../lib/general-agent-api";
import { ChatWindow } from "./ChatWindow";
import { SIX_AGENTS } from "../../types/agents";
import { hueOf, mergeTheaterMessages, type TheaterSession, type TheaterMessage } from "../../lib/sim-theater";

const fixture=vi.hoisted(()=>({states:{} as Record<string, import("../../lib/general-agent-state").GeneralAgentState>,model:{id:"model",service:"service",name:"原模型",serviceLabel:"原服务"}}));
vi.mock("../../lib/auth-storage",()=>({readAuth:()=>({userId:"me",token:"token"}),AUTH_CHANGED_EVENT:"auth"}));
vi.mock("../../hooks/use-composer-data",()=>({useComposerData:()=>({models:[fixture.model],selected:fixture.model,skills:[],agents:[],templates:[],genres:[],loadDirectory:vi.fn(),selectModel:vi.fn(),loadModels:vi.fn()})}));
vi.mock("../../lib/api",async original=>({...await original<object>(),fetchRequestModel:async()=>fixture.model}));
vi.mock("../../hooks/use-general-agent",()=>({useGeneralAgent:(id:string|null)=>({state:id ? fixture.states[id] ?? null : null,connection:"connected",error:null,refresh:async()=>{},cancel:async()=>{},reconnect:()=>{}})}));
vi.mock("../../hooks/use-composer-personas",()=>({useComposerPersonas:()=>({items:[],loading:false,error:null})}));
vi.mock("../../hooks/use-composer-teams",()=>({useComposerTeams:()=>({teams:[],agentCards:[],setTeam:vi.fn(),setAgentCards:vi.fn()})}));
vi.mock("../../lib/general-agent-api",async original=>({...await original<object>(),fetchGeneralSkills:async()=>[],sendGeneralMessage:vi.fn(),openTheaterConversation:vi.fn(async(_book:string,uid:string)=>({sessionId:`theater:${uid}`}))}));
let host: HTMLDivElement, root: Root;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });localStorage.clear();vi.mocked(sendGeneralMessage).mockReset().mockRejectedValue(new TypeError("模型暂不可用"));fixture.states={}; host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const messages: TheaterMessage[] = [{ id: "m1", sessionId: "group", senderId: "writer", senderName: "执笔师", kind: "agent", content: "**正文**", action: "", round: -1, ts: 1 }];
const session: TheaterSession = { id: "group", kind: "masters", name: "六师 · 创作编排", stage: "intent", chapter: null, rounds: 0, members: SIX_AGENTS.map(a => ({ id: a.role, name: a.name, fullName: a.name, hue: hueOf(a.role), agentType: "", plotWeight: 0, speeches: 0, status: "online", bio: a.responsibility })), messages, lastMessage: null, unread: 0, lastSeq: 0, startedAt: 1, updatedAt: 1 };
function Window({id,kind,error}:{id:string;kind:TheaterSession["kind"];error:string|null}){
 const conversation=useAgentConversation({session:{kind:"session",sessionId:id}});
 return <ChatWindow conversation={{...conversation,error}} session={{...session,id,kind}} messages={messages} userMode="participate" live={false} sending={false} loading={false} bookId={null} me={{id:"me",name:"我",hue:20}} onModeChange={()=>{}} onOpenProfile={()=>{}} onChat={()=>{}}/>;
}
async function render(id="group",kind:TheaterSession["kind"]="masters",error:string|null=null){
 let state=emptyGeneralAgentState(id);state=receiveGeneralEvent(state,{type:"message",payload:{messageId:"m1",role:"assistant",parts:[{type:"text",text:"**正文**"}],sender:{id:"writer",name:"执笔师"},final:true},sessionId:id,runId:"run",eventId:"e1",seq:1,createdAt:"2026-10-15T00:00:00Z"} as PublicEvent);fixture.states[id]=state;
 await act(async()=>root.render(<MemoryRouter><Window id={id} kind={kind} error={error}/></MemoryRouter>));
}
async function type(text: string) { await act(async () => { const el = host.querySelector("textarea")!; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text); el.dispatchEvent(new Event("input", { bubbles: true })); }); }
it("uses the same window for six masters, chapter groups and direct chats, and shows failures", async () => {
  for (const kind of ["masters", "round", "direct"] as const) {
    await render("group", kind, "模型暂不可用");
    expect(host.querySelectorAll(".sim-chat-members .sim-chat-face")).toHaveLength(6);
    expect(host.querySelector(".sim-msg-name")?.textContent).toBe("执笔师");
    expect(host.querySelector("strong")?.textContent).toBe("正文");
    expect(host.textContent).toContain("模型暂不可用");
    expect(host.querySelector(".cp textarea")).not.toBeNull();
  }
});
it("preserves failed drafts across chats and never sends a Chinese composition Enter", async () => {
  vi.mocked(sendGeneralMessage).mockClear();
  await render("a"); await type("第一场草稿");
  await act(async () => host.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true })));
  expect(sendGeneralMessage).not.toHaveBeenCalled();
  await act(async () => (host.querySelector("button.cp-send") as HTMLButtonElement).click());
  expect(sendGeneralMessage).toHaveBeenCalledWith(expect.objectContaining({parts:[{type:"text",text:"第一场草稿"}]}),expect.any(AbortSignal));
  expect(host.querySelector("textarea")!.value).toBe("第一场草稿");
  await render("b"); expect(host.querySelector("textarea")!.value).toBe(""); await type("第二场草稿");
  await render("a"); expect(host.querySelector("textarea")!.value).toBe("第一场草稿");
  await render("b"); expect(host.querySelector("textarea")!.value).toBe("第二场草稿");
});
it("deduplicates by saved id while retaining repeated text and other authors", () => {
  const repeated = { ...messages[0], id: "m2" };
  const coauthor = { ...messages[0], id: "m3", senderId: "coauthor", kind: "user" as const };
  expect(mergeTheaterMessages(messages, [messages[0], repeated, coauthor]).map(m => m.id)).toEqual(["m1", "m2", "m3"]);
});

it("uses one General message for original theatre reply/discuss/director/autoplay actions and keeps observe mode read-only",async()=>{
 vi.mocked(sendGeneralMessage).mockResolvedValue({messageId:"saved",runId:"run",status:"queued"});
 const live=async(kind:TheaterSession["kind"],mode:"participate"|"observe"="participate")=>act(async()=>root.render(<MemoryRouter><ChatWindow session={{...session,id:kind,kind}} messages={[]} userMode={mode} live={false} sending={false} loading={false} bookId="book" me={{id:"me",name:"我",hue:20}} onModeChange={()=>{}} onOpenProfile={()=>{}} onChat={()=>{}}/></MemoryRouter>));
 await live("custom");expect(host.querySelectorAll('[data-agent-interaction]')).toHaveLength(1);expect(host.querySelector('input[type=file]')).toBeNull();expect(host.querySelector('[aria-label="添加"]')).toBeNull();
 await type("@规划师 请接话");await act(async()=>host.querySelector<HTMLButtonElement>('.ga-send')!.click());expect(vi.mocked(sendGeneralMessage).mock.calls.at(-1)![0].theater).toMatchObject({bookId:"book",sessionUid:"custom",action:"reply",mentions:["planner"]});
 await act(async()=>[...host.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent?.includes("自演一段"))!.click());expect(vi.mocked(sendGeneralMessage).mock.calls.at(-1)![0]).toMatchObject({theater:{action:"autoplay"},parts:[{type:"text",text:""}]});
 await live("round");await type("讨论后续剧情");await act(async()=>host.querySelector<HTMLButtonElement>('.ga-send')!.click());expect(vi.mocked(sendGeneralMessage).mock.calls.at(-1)![0].theater?.action).toBe("discuss");
 await act(async()=>[...host.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent?.includes("剧情事件"))!.click());await type("城门突然失守");await act(async()=>host.querySelector<HTMLButtonElement>('.ga-send')!.click());expect(vi.mocked(sendGeneralMessage).mock.calls.at(-1)![0].theater?.action).toBe("director_event");
 const count=vi.mocked(sendGeneralMessage).mock.calls.length;await live("round","observe");expect(host.querySelector('textarea')!.disabled).toBe(true);await act(async()=>host.querySelector<HTMLButtonElement>('.ga-send')!.click());expect(sendGeneralMessage).toHaveBeenCalledTimes(count);
});
