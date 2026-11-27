import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { queryStrict, listAgents, upsertAgent, agentUid } from "@skoob/core/db";
import { syncDeconstructionExpertTeam } from "./deconstruction-expert-team.js";

it("图谱名册使用持久 ID，同名不合并，改名重试仍是原卡", async () => {
  const slug = `identity-${randomUUID()}`;
  await queryStrict("INSERT INTO asset(type,slug,title,creator_user_id,graph_id,visibility) VALUES ('book',$1,'测试','owner',$1,'private')", [slug]);
  const entities = [1,2].map(n => ({ nodeId: `node-${n}`, entity: { name: "老周", persona: `人设${n}`, goal: "活下去", conflict: "对手", abilities: "推理", agent_uid: `persistent-${slug}-${n}` } }));
  const graph = {
    executeRead: async () => entities,
    executeWrite: async (_q: string, p: Record<string, unknown>) => { const e=entities.find(e=>e.nodeId===p.nodeId); if(e) e.entity.agent_uid ||= String(p.uid); },
  };
  await syncDeconstructionExpertTeam(graph as never,slug);
  const before = await listAgents({ origin:`book:${slug}` });
  expect(before).toHaveLength(2);
  entities[0]!.entity.name = "周先生";
  await syncDeconstructionExpertTeam(graph as never,slug);
  const after = await listAgents({ origin:`book:${slug}` });
  expect(after).toHaveLength(2);
  expect(after.find(a=>a.uid===entities[0]!.entity.agent_uid)?.name).toBe("周先生");
});

it("旧图谱首次绑定保留已发布名册 UID，绑定后不再按名字判断身份", async () => {
  const slug = `legacy-${randomUUID()}`;
  await queryStrict("INSERT INTO asset(type,slug,title,creator_user_id,graph_id,visibility) VALUES ('book',$1,'测试','owner',$1,'private')", [slug]);
  const old = await upsertAgent({ name:"甲",origin:`book:${slug}` });
  expect(old.uid).toBe(agentUid(`book:${slug}`,"甲"));
  const entity: Record<string,unknown> = { name:"甲",persona:"谨慎",goal:"目标",conflict:"冲突",abilities:"能力" };
  const graph = { executeRead:async(q:string)=>q.includes("AS uid")?[{uid:entity.agent_uid}]:[{nodeId:"node-1",entity}], executeWrite:async(_q:string,p:Record<string,unknown>)=>{entity.agent_uid ||= p.uid;} };
  await syncDeconstructionExpertTeam(graph as never,slug);
  expect(entity.agent_uid).toBe(old.uid);
  expect(await listAgents({origin:`book:${slug}`})).toHaveLength(1);
});
