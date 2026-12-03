import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, expect, it } from "vitest";
import { requirePool, GeneralAgentStore, type DatabasePool } from "@skoob/core/db";
import { GeneralEventRelay } from "./event-relay.js";
let pool: DatabasePool;
const relays: GeneralEventRelay[] = [];
beforeAll(() => { pool = requirePool(); });
afterAll(() => { for (const relay of relays) relay.close(); });
it("wakes only the owning session after commit and supports two API subscribers", async () => {
  const store = new GeneralAgentStore(pool), owner = randomUUID();
  const { sessionId } = await store.createSession(owner, randomUUID());
  const a = new GeneralEventRelay(pool), b = new GeneralEventRelay(pool); relays.push(a,b);
  const first = await a.subscribe(owner,sessionId), second = await b.subscribe(owner,sessionId);
  const stranger = await a.subscribe(randomUUID(),sessionId);
  const controller = new AbortController();
  for (const sub of [first,second,stranger]) { await sub.wait(controller.signal); sub.takeAttachments(); expect(sub.takeReplay()).toBe(true); }
  const live = { kind: "status" as const, runId: "live-run", summary: "streaming" };
  a.publishLive(owner, sessionId, live);
  await Promise.all([first.wait(controller.signal), second.wait(controller.signal)]);
  for (const sub of [first,second]) {
    expect(sub.takeLiveEvents()).toEqual([live]);
    expect(sub.takeReplay()).toBe(false);
  }
  let leaked = false;
  const foreign = stranger.wait(controller.signal).then(() => { if (!controller.signal.aborted) leaked = true; });
  const wakes = [first.wait(controller.signal), second.wait(controller.signal)];
  await store.submitMessage(owner, { sessionId,messageId:randomUUID(),parts:[{type:"text",text:"wake"}],model:{service:"fixture",model:"fixture"},selectedAgentAssetIds:[],selectedSkillAssetIds:[],capabilityRefs:[],creationStrategy:"fast" });
  await Promise.all(wakes); expect(leaked).toBe(false);
  expect(first.takeReplay()).toBe(true);
  expect(second.takeReplay()).toBe(true);
  expect((await store.readEvents(owner,sessionId)).length).toBe(2);
  controller.abort(); await foreign;
  first.close();second.close();stranger.close();
});
it("does not expose rolled back notifications", async () => {
  const relay = new GeneralEventRelay(pool);relays.push(relay);
  const sub = await relay.subscribe("rollback-owner","rollback-session"), signal = new AbortController();
  await sub.wait(signal.signal); sub.takeAttachments();
  let notified = false;
  const waiting = sub.wait(signal.signal).then(() => { if (!signal.signal.aborted) notified = true; });
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_notify('skoob_general_events',$1)",[JSON.stringify({owner:"rollback-owner",session:"rollback-session",kind:"attachment"})]);
    await db.query("ROLLBACK");
    await new Promise(resolve => setTimeout(resolve,30));
    expect(notified).toBe(false);
  } finally {db.release();signal.abort();await waiting;sub.close();}
});
it("shares one LISTEN connection across 100 idle sessions",async()=>{
  const relay=new GeneralEventRelay(pool);relays.push(relay);
  const before=pool.totalCount;
  const subscriptions=await Promise.all(Array.from({length:100},(_,i)=>relay.subscribe("idle-owner",`idle-${i}`)));
  expect(pool.totalCount-before).toBeLessThanOrEqual(1);
  const controller=new AbortController();
  for(const sub of subscriptions)await sub.wait(controller.signal);
  let wakes=0;
  const waits=subscriptions.map(sub=>sub.wait(controller.signal).then(()=>{if(!controller.signal.aborted)wakes++;}));
  await new Promise(resolve=>setTimeout(resolve,1200));expect(wakes).toBe(0);
  controller.abort();await Promise.all(waits);subscriptions.forEach(sub=>sub.close());
});
