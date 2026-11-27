import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { GeneralAgentStore } from "../db/general-agent-store.js";

let pool: Pool, store: GeneralAgentStore;
beforeAll(async () => {
  const url = new URL(process.env.SKOOB_DATABASE_URL!);
  if (!url.searchParams.get("options")?.includes("search_path=")) throw new Error("Isolated test schema required");
  pool = new Pool({ connectionString: url.toString() });
  store = new GeneralAgentStore(pool);
});
afterAll(async () => { await pool?.end(); });

it("persists the original conversation and reopens it across callers without replacing history", async () => {
  const owner = randomUUID(), binding = { kind: "source" as const, id: randomUUID() };
  const origin = await store.createSession(owner, randomUUID());
  expect(await store.openInteraction(owner, binding, origin.sessionId)).toEqual(origin);
  expect(await store.openInteraction(owner, binding)).toEqual(origin);
  const fresh = new GeneralAgentStore(pool);
  expect(await fresh.openInteraction(owner, binding)).toEqual(origin);
  const other = await store.createSession(owner, randomUUID());
  expect(await store.openInteraction(owner, binding, other.sessionId)).toEqual(origin);
  const staleOtherAccount=await store.createSession(randomUUID(),randomUUID());
  expect(await store.openInteraction(owner,binding,staleOtherAccount.sessionId)).toEqual(origin);
  expect((await store.readSnapshot(owner, origin.sessionId)).messages).toEqual([]);
});

it("keeps owner and resource kind separate and rejects an unowned origin", async () => {
  const owner = randomUUID(), stranger = randomUUID(), id = randomUUID();
  const origin = await store.createSession(owner, randomUUID());
  await expect(store.openInteraction(stranger, { kind: "source", id }, origin.sessionId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const project = await store.openInteraction(owner, { kind: "source", id });
  const book = await store.openInteraction(owner, { kind: "book", id });
  const privateProject = await store.openInteraction(stranger, { kind: "source", id });
  expect(new Set([project.sessionId, book.sessionId, privateProject.sessionId]).size).toBe(3);
});

it("reuses the existing project fallback conversation and converges concurrent opens", async () => {
  const owner = randomUUID(), binding = { kind: "source" as const, id: randomUUID() };
  const previous = await store.createSession(owner, `source:${binding.id}`);
  const opened = await Promise.all(Array.from({ length: 5 }, () => store.openInteraction(owner, binding)));
  expect(opened).toEqual(Array(5).fill(previous));
});

it("promotes original history once without replaying inputs, tools, workflow work or billing", async () => {
  const owner=randomUUID(),sessionId=randomUUID();
  await pool.query("INSERT INTO agent_session(slug,owner_user_id,session_kind,book_id) VALUES($1,$2,'book','original-book')",[sessionId,owner]);
  const history=[{ role:"user",content:"保留原要求",timestamp:1 },{ role:"assistant",content:[{type:"text",text:"保留原回复"}],timestamp:2 }];
  const timeline=[{ type:"message" as const,payload:{ messageId:"original-user-id",role:"user" as const,parts:[{type:"text" as const,text:"保留原要求"}] } },
    {type:"input_applied" as const,payload:{ messageId:"original-user-id",appliedTo:"current_turn" as const }},
    {type:"message" as const,payload:{ messageId:"original-assistant-id",role:"assistant" as const,parts:[{type:"text" as const,text:"保留原回复"}],final:true }}];
  expect(await store.promoteSession(owner,sessionId,{ messages:history,events:timeline })).toBe(true);
  expect(await store.promoteSession(owner,sessionId,{ messages:[],events:[] })).toBe(false);
  const snapshot=await store.readSnapshot(owner,sessionId);
  expect(snapshot.sessionId).toBe(sessionId);
  expect(snapshot.messages).toEqual([]); // Imported user text is history, never runnable inbox work.
  expect(snapshot.events.filter(event=>event.type==="message").map(event=>event.type==="message" && event.payload.messageId)).toEqual(["original-user-id","original-assistant-id"]);
  expect(snapshot.runs).toHaveLength(1);expect(snapshot.runs[0]!.status).toBe("succeeded");
  expect((await store.previousCheckpoint(owner,sessionId,"new-run")).messages).toEqual(history);
  const original=(await pool.query("SELECT book_id,session_kind FROM agent_session WHERE slug=$1",[sessionId])).rows[0];
  expect(original).toEqual({book_id:"original-book",session_kind:"book"});
  expect((await pool.query("SELECT count(*)::int AS count FROM agent_input WHERE session_id=$1",[sessionId])).rows[0].count).toBe(0);
});

it("does not promote another owner's history",async()=>{
  const owner=randomUUID(),sessionId=randomUUID();
  await pool.query("INSERT INTO agent_session(slug,owner_user_id,session_kind) VALUES($1,$2,'book')",[sessionId,owner]);
  await expect(store.promoteSession(randomUUID(),sessionId,{messages:[],events:[]})).rejects.toMatchObject({code:"NOT_FOUND"});
  expect((await pool.query("SELECT general_contract_version FROM agent_session WHERE slug=$1",[sessionId])).rows[0].general_contract_version).toBeNull();
});

it("archives paid tool receipts without public full text or runnable inputs, and reads them only in the original account and session",async()=>{
  const owner=randomUUID(),sessionId=randomUUID(),callId="original-provider-call",receipt={content:[{type:"text",text:"原有付费工具的完整结果"}],details:{source:"original"}};
  await pool.query("INSERT INTO agent_session(slug,owner_user_id,session_kind) VALUES($1,$2,'book')",[sessionId,owner]);
  await store.promoteSession(owner,sessionId,{messages:[],events:[],tools:[{callId,name:"original_tool",status:"succeeded",receipt}]});
  const snapshot=await store.readSnapshot(owner,sessionId),run=snapshot.runs[0]!;
  expect(snapshot.runs).toHaveLength(1);
  expect(snapshot.events.some(event=>JSON.stringify(event).includes("原有付费工具的完整结果"))).toBe(false);
  expect(await store.readToolReceipt(owner,sessionId,run.id,callId)).toEqual({callId,name:"original_tool",status:"succeeded",receipt});
  const row=(await pool.query("SELECT slug,logical_step_key,status FROM agent_tool_call WHERE run_id=$1",[run.id])).rows[0];
  expect(row.slug).not.toBe(callId);expect(row.logical_step_key).toBe(callId);expect(row.status).toBe("succeeded");
  expect((await pool.query("SELECT count(*)::int AS count FROM agent_input WHERE session_id=$1",[sessionId])).rows[0].count).toBe(0);
  await expect(store.readToolReceipt(randomUUID(),sessionId,run.id,callId)).rejects.toMatchObject({code:"NOT_FOUND"});
  const other=await store.createSession(owner,randomUUID());
  await expect(store.readToolReceipt(owner,other.sessionId,run.id,callId)).rejects.toMatchObject({code:"NOT_FOUND"});
  await expect(store.readToolReceipt(owner,sessionId,run.id,"missing")).rejects.toMatchObject({code:"NOT_FOUND"});
  const otherLegacy=randomUUID();
  await pool.query("INSERT INTO agent_session(slug,owner_user_id,session_kind) VALUES($1,$2,'book')",[otherLegacy,owner]);
  await store.promoteSession(owner,otherLegacy,{messages:[],events:[],tools:[{callId,name:"original_tool",status:"failed",receipt:{error:"原有错误"}}]});
  const next=(await store.readSnapshot(owner,otherLegacy)).runs[0]!;
  expect((await store.readToolReceipt(owner,otherLegacy,next.id,callId)).status).toBe("failed");
  expect((await store.readToolReceipt(owner,sessionId,run.id,callId)).receipt).toEqual(receipt);
});

it("imports only new domain messages with original authors and a durable cursor, without replaying creative work",async()=>{
  const owner=randomUUID(),{sessionId}=await store.createSession(owner,randomUUID()),sourceKey="theater:book:original-room";
  const event=(id:string,text:string)=>({type:"message" as const,payload:{messageId:id,role:"assistant" as const,parts:[{type:"text" as const,text}],sender:{id:"original-character",name:"原角色"},final:true}});
  expect(await store.conversationImportCursor(owner,sessionId,sourceKey)).toBe(0);
  await Promise.all(Array.from({length:3},()=>store.importConversationMessages(owner,sessionId,{sourceKey,after:1,events:[event("original-message","原句子")]})));
  expect(await store.conversationImportCursor(owner,sessionId,sourceKey)).toBe(1);
  await store.importConversationMessages(owner,sessionId,{sourceKey,after:2,events:[event("original-message","原句子"),event("next-message","接续句子")]});
  await store.importConversationMessages(owner,sessionId,{sourceKey,after:1,events:[event("original-message","原句子")]});
  expect(await store.conversationImportCursor(owner,sessionId,sourceKey)).toBe(2);
  const snapshot=await store.readSnapshot(owner,sessionId);
  expect(snapshot.events.filter(e=>e.type==="message")).toMatchObject([
    {payload:{messageId:"original-message",sender:{id:"original-character",name:"原角色"}}},
    {payload:{messageId:"next-message",sender:{name:"原角色"}}},
  ]);
  expect(snapshot.runs).toHaveLength(1);expect(snapshot.runs[0]!.status).toBe("succeeded");
  expect(snapshot.messages).toEqual([]);expect(await store.previousCheckpoint(owner,sessionId,"future-run")).toEqual({});
  await expect(store.importConversationMessages(randomUUID(),sessionId,{sourceKey,after:3,events:[event("stranger","其他账号")]})).rejects.toMatchObject({code:"NOT_FOUND"});
  await expect(store.conversationImportCursor(randomUUID(),sessionId,sourceKey)).rejects.toMatchObject({code:"NOT_FOUND"});
});

it("keeps restored model context out of a public conversation read while preserving the original checkpoint",async()=>{
  const owner=randomUUID(),sessionId=randomUUID(),history=[{role:"toolResult",content:[{type:"text",text:"只用于原执行器恢复的完整工具内容"}]}];
  await pool.query("INSERT INTO agent_session(slug,owner_user_id,session_kind) VALUES($1,$2,'book')",[sessionId,owner]);
  await store.promoteSession(owner,sessionId,{messages:history,events:[]});
  const raw=await store.readSnapshot(owner,sessionId),view=await store.readSnapshot(owner,sessionId,true);
  expect(raw.runs[0]!.checkpoint.messages).toEqual(history);
  expect(view.runs[0]!.checkpoint).toEqual({});
  expect(JSON.stringify(view)).not.toContain("只用于原执行器恢复的完整工具内容");
  expect((await store.previousCheckpoint(owner,sessionId,"next")).messages).toEqual(history);
});
