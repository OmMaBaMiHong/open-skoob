import { beforeAll, afterAll, beforeEach, expect, it } from "vitest";
import { createPgCatalogSchema, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { upsertUserAvatar, readUserAvatar, bindUserAssistantToBook, listBookAvatars } from "../db/user-store.js";
import { readFile } from "node:fs/promises";
import { upsertAgent, listAgents, getAgent } from "../db/agent-store.js";

let pg: PgCatalogSchema;
beforeAll(async () => { pg = await createPgCatalogSchema("identity-separation"); }, 60_000);
beforeEach(async () => { await pg.truncateAll(); });
afterAll(async () => { await pg?.cleanup(); });

it("个人助手同名、同 handle 按账号隔离，改名保留 ID，不进入书籍名册", async () => {
  const first = await upsertUserAvatar({ userId: "u1", name: "阿伟", handle: "awei", persona: "甲的助手" });
  await upsertUserAvatar({ userId: "u2", name: "阿伟", handle: "awei", persona: "乙的助手" });
  const before = (await pg.pool.query("SELECT id,uid FROM user_assistant WHERE owner_user_id='u1'")).rows[0];
  await upsertUserAvatar({ userId: "u1", name: "改名", handle: "awei", persona: "新性格" });
  expect(await readUserAvatar("u1")).toMatchObject({ uid: first.uid, name: "改名" });
  expect(await readUserAvatar("u2")).toMatchObject({ name: "阿伟", persona: "乙的助手" });
  expect((await pg.pool.query("SELECT id,uid FROM user_assistant WHERE owner_user_id='u1'")).rows[0]).toEqual(before);
  expect(await listAgents()).toEqual([]);
});

it("书中同名不同 UID 保留两份，改名和续写都更新原数字 ID", async () => {
  const first = await upsertAgent({ uid: "entity-1", origin: "book:b1", name: "老周", persona: "船夫" });
  await upsertAgent({ uid: "entity-2", origin: "book:b1", name: "老周", persona: "医生" });
  const before = (await pg.pool.query("SELECT id FROM agent WHERE uid=$1", [first.uid])).rows[0];
  await upsertAgent({ uid: first.uid, origin: "book:b1", name: "周先生", goal: "回家" });
  expect(await getAgent(first.uid)).toMatchObject({ name: "周先生", persona: "船夫", goal: "回家" });
  expect((await pg.pool.query("SELECT id FROM agent WHERE uid=$1", [first.uid])).rows[0]).toEqual(before);
  expect(await listAgents({ origin: "book:b1" })).toHaveLength(2);
});

it("稳定 UID 不允许把另一来源的档案覆盖", async () => {
  await upsertAgent({ uid: "entity-1", origin: "book:b1", name: "甲" });
  await expect(upsertAgent({ uid: "entity-1", origin: "book:b2", name: "乙" })).rejects.toThrow();
  expect(await getAgent("entity-1")).toMatchObject({ origin: "book:b1", name: "甲" });
});

it("旧调用写入兼容保留，个人助手不得走书中档案入口", async () => {
  const first = await upsertAgent({ origin: "book:old", name: "主角" });
  expect((await upsertAgent({ origin: "book:old", name: "主角", goal: "前进" })).uid).toBe(first.uid);
  await expect(upsertAgent({ origin: "user-avatar", name: "个人助手", ownerUserId: "u1" })).rejects.toThrow();
});

it("迁移保留旧个人助手 ID、设置和参与选择，并从书籍档案中移出", async () => {
  await pg.pool.query(`INSERT INTO agent(id,uid,owner_user_id,name,origin,persona,handle,behavior)
    VALUES (321,'old-avatar','old-user','旧助手','user-avatar','原有人设','same-handle','原有风格')`);
  await pg.pool.query("INSERT INTO agent_book(agent_id,book_id,role) VALUES (321,'old-book','user-agent')");
  const sql = await readFile(new URL("../db/migrations/071_user_assistant_identity.sql",import.meta.url),"utf8");
  await pg.pool.query(sql);
  expect(await readUserAvatar("old-user")).toMatchObject({uid:"old-avatar",name:"旧助手",persona:"原有人设",style:"原有风格"});
  expect((await pg.pool.query("SELECT id FROM user_assistant WHERE uid='old-avatar'")).rows[0].id).toBe("321");
  expect(await listBookAvatars("old-book")).toHaveLength(1);
  expect(await getAgent("old-avatar")).toBeNull();
  expect((await pg.pool.query("SELECT record->>'persona' AS persona FROM agent_user_assistant_legacy WHERE id=321")).rows[0].persona).toBe("原有人设");
  await bindUserAssistantToBook("old-user","new-book");
  expect(await listBookAvatars("new-book")).toHaveLength(1);
  expect(await listAgents({bookId:"new-book"})).toHaveLength(0);
});
