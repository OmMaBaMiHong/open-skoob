import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSimulationTheater } from "./use-simulation-theater";
import type { AgentEvent, ChatSessionDto, ChatMessageDto } from "../lib/api";

const fixture = vi.hoisted(() => ({ source: null as ((event: AgentEvent) => void) | null, rows: [] as ChatMessageDto[], fail: false, wait: null as Promise<void> | null, reply: vi.fn() }));
const group = { uid: "group", id: 1, kind: "direct", title: "角色", stage: "", chapter: null, members: [{ ref: "角色", name: "角色", speeches: 0 }], lastSeq: 0, unread: 0, createdAt: "2026-10-03T00:00:00Z", updatedAt: "2026-10-03T00:00:00Z" } as unknown as ChatSessionDto;
vi.mock("../lib/api", async original => ({ ...await original<object>(),
  AgentEventSource: class { constructor(callback: (event: AgentEvent) => void) { fixture.source = callback; } connect() {} disconnect() {} },
  fetchChapterCatalog: async () => ({ chapters: [] }), fetchGraphAgents: async () => [], fetchLoopState: async () => ({ snapshot: null, loopId: null, hasSimulation: false, strategy: "fast" }),
  fetchChatSessions: async () => [{ ...group, lastSeq: fixture.rows.length }], fetchChatMessages: async (_book: string, _uid: string, options: { afterSeq: number }) => fixture.rows.filter(row => row.seq > options.afterSeq), markChatSessionRead: async () => {},
  requestTheaterReplies: async () => {
    fixture.reply();
    if (fixture.wait) await fixture.wait;
    fixture.rows = [{ id: 1, seq: 1, senderKind: "user", senderRef: "coauthor", senderName: "合作者", content: "你好", action: "", round: null, createdAt: "2026-10-03T00:00:01Z", meta: {} }];
    if (fixture.fail) throw new Error("模型未能开口");
    fixture.rows.push({ ...fixture.rows[0], id: 2, seq: 2, senderKind: "agent", senderRef: "角色", senderName: "角色", content: "回话" });
    return { replies: [{ name: "角色", content: "回话", reason: "" }] };
  },
}));
let host: HTMLDivElement, root: Root, theater: ReturnType<typeof useSimulationTheater>;
function Harness({ bookId = "book" }: { bookId?: string }) { theater = useSimulationTheater(bookId, "host"); return null; }
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); fixture.rows = []; fixture.fail = false; fixture.wait = null; fixture.reply.mockClear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(<Harness />));
  await act(async () => theater.setUserMode("participate"));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
it("recovers saved replies on domain resync without a second chat sender, preserving saved ids and coauthors", async () => {
 fixture.rows=[{id:1,seq:1,senderKind:"user",senderRef:"coauthor",senderName:"合作者",content:"你好",action:"",round:null,createdAt:"2026-10-03T00:00:01Z",meta:{}},{id:2,seq:2,senderKind:"agent",senderRef:"角色",senderName:"角色",content:"回话",action:"",round:null,createdAt:"2026-10-03T00:00:02Z",meta:{}}];
 await act(async()=>fixture.source!({type:"stream:resync",data:{}} as AgentEvent));
 expect(theater.activeMessages.map(message=>[message.id,message.senderId,message.content])).toEqual([["m1","coauthor","你好"],["m2","角色","回话"]]);
 await act(async()=>fixture.source!({type:"theater:message",data:{bookId:"book",groupId:"group",message:{id:"m2",senderId:"角色",senderName:"角色",kind:"agent",content:"回话",createdAt:1}}} as AgentEvent));
 expect(theater.activeMessages).toHaveLength(2);expect(fixture.reply).not.toHaveBeenCalled();expect("send" in theater).toBe(false);expect("autoplay" in theater).toBe(false);
});
it("keeps already-saved user lines during a failed actor run without creating a phantom reply",async()=>{
 fixture.rows=[{id:1,seq:1,senderKind:"user",senderRef:"coauthor",senderName:"合作者",content:"你好",action:"",round:null,createdAt:"2026-10-03T00:00:01Z",meta:{}}];
 await act(async()=>fixture.source!({type:"stream:resync",data:{}} as AgentEvent));
 expect(theater.activeMessages).toHaveLength(1);expect(theater.activeMessages[0].id).toBe("m1");expect(theater.sending).toBe(false);expect(fixture.reply).not.toHaveBeenCalled();
});
it("does not carry old book messages or actor deltas into a newly selected book",async()=>{
 await act(async()=>root.render(<Harness bookId="another-book"/>));
 await act(async()=>fixture.source!({type:"theater:message",data:{bookId:"book",groupId:"group",message:{id:"old",senderId:"角色",content:"旧消息"}}} as AgentEvent));
 expect(theater.error).toBeNull();expect(theater.activeMessages).toHaveLength(0);expect(fixture.reply).not.toHaveBeenCalled();
});
