import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { GeneralAgentStore } from "../db/general-agent-store.js";
import { SkillLoader } from "../db/skill-loader.js";
import { readUserAvatar, syncUserFromSub2api, upsertUserAvatar } from "../db/user-store.js";
import { createUserMemoryTools } from "../agent/general/user-memory-tools.js";
import { UserMemory } from "../agent-memory/user-memory.js";

let pg: PgCatalogSchema;
const describeDb = hasCatalogDatabase ? describe : describe.skip;
describeDb("用户记忆沿原服务沉淀和召回", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("user_memory"); }, 60000);
  beforeEach(async () => {
    await pg.truncateAll();
    for (const id of ["1", "2"]) {
      await syncUserFromSub2api({ id, email: `${id}@fixture.invalid`, username: `用户${id}` });
      await upsertUserAvatar({ userId: id, name: `用户${id}`, persona: "用户手写的人设", enabled: false, plotWeight: 85 });
    }
  });
  afterAll(async () => { await pg?.cleanup(); });
  async function turn(owner: string, text: string) {
    const store = new GeneralAgentStore(pg.pool);
    const session = await store.createSession(owner, randomUUID());
    const input = { sessionId: session.sessionId, messageId: randomUUID(), parts: [{ type: "text" as const, text }],
      model: { service: "fixture", model: "fixture" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" as const };
    const run = await store.submitMessage(owner, input);
    const lease = (await store.claimRun(run.runId, "user-memory-test", 60000))!;
    const tools = await createUserMemoryTools(pg.pool, { ownerId: owner, sessionId: input.sessionId, messageId: input.messageId, taskId: run.runId, assertActive: async () => { await store.readRun(lease); } });
    return { tools, input, store, lease };
  }
  const execute = async (tools: Awaited<ReturnType<typeof createUserMemoryTools>>, name: string, args: unknown, call = randomUUID()) =>
    (await tools.capabilities.find(cap => cap.tool.name === name)!.tool.execute(call, args)).details as Record<string, any>;

  it("本人偏好保存一次，重建服务的新会话按摘要→正文读到，其他账号不可读", async () => {
    const quote = "记住我的创作偏好：喜欢慢热感情线，避免误会拖太久。";
    const first = await turn("1", quote);
    const args = { key: "感情线", quote, kind: "preference" };
    const saved = await execute(first.tools, "retain_user_memory", args, "same-call");
    expect(saved.accepted).toBe(true);
    expect(await execute(first.tools, "retain_user_memory", args, "same-call")).toEqual(saved);
    await first.store.saveRunCheckpoint(first.lease, {}, [first.input.messageId]);
    await first.store.finishRun(first.lease, { status: "succeeded", summary: "偏好已记录" });
    const next = await turn("1", "请按之前的偏好分析感情线。");
    const found = await execute(next.tools, "search_user_memory", { query: "慢热" });
    expect(found.items).toHaveLength(1);
    expect(found.items[0].brief).toContain("慢热");
    expect(found.items[0].content).toBeUndefined();
    const detail = await execute(next.tools, "read_user_memory", { revisionId: found.items[0].revisionId });
    expect(detail.content).toBe(quote);
    expect(detail.evidence[0].sourceRef).toContain(first.input.messageId);
    const stranger = await turn("2", "慢热");
    expect((await execute(stranger.tools, "search_user_memory", { query: "慢热" })).items).toHaveLength(0);
    await expect(execute(stranger.tools, "read_user_memory", { revisionId: found.items[0].revisionId })).rejects.toThrow();
    const avatar = (await readUserAvatar("1"))!;
    expect(avatar.persona).toBe("用户手写的人设");
    expect(avatar.plotWeight).toBe(85);
    expect(avatar.enabled).toBe(false);
    expect(avatar.profileExtra.userMemory).toMatchObject({ memories: 1, experiences: 0 });
  });
  it("附件/AI台词不能成为本人偏好；有效反馈沿原话沉淀，来源删除后不召回", async () => {
    const fiction = await turn("1", "请写一段台词：角色说‘我喜欢快节奏’。");
    await expect(execute(fiction.tools, "retain_user_memory", { key: "节奏", quote: "我喜欢快节奏", kind: "preference" })).rejects.toMatchObject({ code: "USER_MEMORY_QUOTE_NOT_CURRENT_INPUT" });
    await expect(execute(fiction.tools, "retain_user_memory", { key: "节奏", quote: fiction.input.parts[0]!.text, kind: "preference" })).rejects.toMatchObject({ code: "USER_MEMORY_PREFERENCE_NOT_EXPLICIT" });
    const feedback = await turn("1", "这次拆解没给出原文依据，下次请附原文引用。");
    await execute(feedback.tools, "retain_user_memory", { key: "原文引用", quote: feedback.input.parts[0]!.text, kind: "note" });
    expect(await new UserMemory(pg.pool, "1").recall("原文")).toContain("附原文引用");
    await pg.pool.query("DELETE FROM agent_input WHERE owner_id=$1 AND message_id=$2", ["1", feedback.input.messageId]);
    expect(await new UserMemory(pg.pool, "1").recall("原文")).toBe("");
    expect((await readUserAvatar("1"))!.profileExtra.userMemory).toMatchObject({ memories: 0, experiences: 0 });
  });
  it("用户化身用原技能绑定校验，不能绑定到别人的化身", async () => {
    const asset = (await pg.pool.query("INSERT INTO asset(type,slug,title,creator_user_id) VALUES('skill','binding-fixture','原技能','1') RETURNING id::text")).rows[0].id;
    await pg.pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'SKILL.md','按原文分析')", [asset]);
    const skills = new SkillLoader(pg.pool);
    const own = (await readUserAvatar("1"))!;
    await skills.setAgentSkillAssetIds("1", own.uid, [asset]);
    expect((await readUserAvatar("1"))!.profileExtra.skillAssetIds).toEqual([asset]);
    await expect(skills.setAgentSkillAssetIds("2", own.uid, [asset])).rejects.toThrow("不可编辑");
    expect((await pg.pool.query("SELECT creator_user_id FROM asset WHERE id=$1", [asset])).rows[0].creator_user_id).toBe("1");
  });
});
