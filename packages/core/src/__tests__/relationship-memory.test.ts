import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createRelationshipMemoryTools } from "../agent/general/relationship-memory-tools.js";
import { GeneralAgentStore } from "../db/general-agent-store.js";
import { syncUserFromSub2api, upsertUserAvatar } from "../db/user-store.js";
import { createPgCatalogSchema, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import type { AgentMessageInput } from "../agent/general/contracts.js";
let pg: PgCatalogSchema;
beforeAll(async () => { pg = await createPgCatalogSchema("relationship_memory"); }, 60000);
afterAll(async () => { await pg?.cleanup(); });
async function setup() {
  const owner = randomUUID(); await syncUserFromSub2api({ id: owner }); await upsertUserAvatar({ userId: owner, name: "我的智能体", persona: "本人设定" });
  const store = new GeneralAgentStore(pg.pool); const { sessionId } = await store.createSession(owner, randomUUID());
  const input: AgentMessageInput = { messageId: randomUUID(), sessionId, parts: [{ type: "text", text: "对象A的MBTI是INTJ，主观综合评分80。今天约好了周六见面。" }],
    model: { service: "fixture", model: "fixture" }, creationStrategy: "coding", capabilityRefs: [], selectedSkillAssetIds: [], selectedAgentAssetIds: [] };
  const { runId } = await store.submitMessage(owner, input); const lease = (await store.claimRun(runId, "memory-fixture", 60000))!;
  const tools = createRelationshipMemoryTools(pg.pool, lease, { assertActive: () => store.readRun(lease), question: question => store.recordQuestion(lease, question) });
  const call = async (name: string, args: unknown, id = randomUUID()) => (await tools.find(tool => tool.tool.name === name)!.tool.execute(id, args)).details as any;
  const approve = async (action: string, subjectId?: string) => {
    const question = await call("control_relationship_memory", { action, subjectId });
    const pending = (await store.readRun(lease)).checkpoint.question as any;
    await store.answerQuestion(owner, runId, question.questionId, pending.revision, { ...input, messageId: randomUUID(), parts: [{ type: "text", text: "确认" }] }, 0);
    return { action, subjectId, questionId: question.questionId };
  };
  return { owner, call, approve, store, lease };
}
const entry = { scope: "object", subjectId: "obj-a", field: "mbti", value: "INTJ", confidence: "high", sourceType: "user_statement", quote: "对象A的MBTI是INTJ" };
it("can undo a specified earlier operation without erasing later unrelated fields", async () => {
  const { call, approve } = await setup(); await call("control_relationship_memory", await approve("enable"));
  const first = await call("update_relationship_memory", entry);
  await call("update_relationship_memory", { ...entry, field: "subjective_score", value: "80", quote: "主观综合评分80" });
  await call("control_relationship_memory", { action: "undo", operationId: first.operationId });
  const entries = (await call("read_relationship_memory", { subjectId: "obj-a" })).entries;
  expect(entries).toHaveLength(1); expect(entries[0]).toMatchObject({ field: "subjective_score", value: "80" });
});
it("works before personal profile setup and only creates an inactive data container after consent", async () => {
  const { owner, call, approve } = await setup();
  await pg.pool.query("DELETE FROM user_assistant WHERE owner_user_id=$1", [owner]);
  expect(await call("relationship_memory_status", {})).toMatchObject({ enabled: false, entries: 0 });
  expect((await pg.pool.query("SELECT id FROM user_assistant WHERE owner_user_id=$1", [owner])).rowCount).toBe(0);
  await call("control_relationship_memory", await approve("enable"));
  expect((await pg.pool.query("SELECT persona,status FROM user_assistant WHERE owner_user_id=$1", [owner])).rows[0]).toMatchObject({ persona: "", status: "archived" });
  await call("update_relationship_memory", entry);
  expect((await call("read_relationship_memory", { subjectId: "obj-a" })).entries).toHaveLength(1);
});
it("requires real consent, rejects invented facts, retains objects separately and survives a new tool instance", async () => {
  const { call, approve, store, lease } = await setup();
  expect(await call("relationship_memory_status", {})).toMatchObject({ enabled: false, entries: 0 });
  await expect(call("update_relationship_memory", entry)).rejects.toThrow("DISABLED");
  await expect(call("control_relationship_memory", { action: "enable", questionId: "invented" })).rejects.toThrow("NOT_CONFIRMED");
  await call("control_relationship_memory", await approve("enable"));
  await call("update_relationship_memory", entry, "first-write");
  await call("update_relationship_memory", entry, "first-write");
  expect((await call("read_relationship_memory", { subjectId: "obj-a" })).entries).toHaveLength(1);
  const reopened = createRelationshipMemoryTools(pg.pool, lease, { assertActive: () => store.readRun(lease), question: question => store.recordQuestion(lease, question) });
  expect((await reopened.find(tool => tool.tool.name === "read_relationship_memory")!.tool.execute("reopen", { subjectId: "obj-a" })).details).toMatchObject({ entries: [expect.objectContaining({ value: "INTJ" })] });
  expect((await call("read_relationship_memory", { subjectId: "obj-b" })).entries).toEqual([]);
  await expect(call("update_relationship_memory", { ...entry, value: "ENTJ" })).rejects.toThrow("FIELD_NOT_STATED");
  await expect(call("update_relationship_memory", { ...entry, sourceType: "model_inference" })).rejects.toThrow("INFERENCE_NOT_FACT");
  const other = await setup(); expect((await other.call("read_relationship_memory", { subjectId: "obj-a", mode: "show" })).entries).toEqual([]);
});
it("pause stops recall; undo is replay safe; forget/delete clear undo history and cannot be replayed on new data", async () => {
  const { call, approve } = await setup();
  await call("control_relationship_memory", await approve("enable")); await call("update_relationship_memory", entry);
  await call("control_relationship_memory", { action: "pause" });
  expect(await call("read_relationship_memory", { subjectId: "obj-a" })).toMatchObject({ status: "disabled", entries: [] });
  expect((await call("read_relationship_memory", { mode: "show" })).entries).toHaveLength(1);
  await expect(call("update_relationship_memory", entry)).rejects.toThrow("DISABLED");
  await call("control_relationship_memory", { action: "resume" });
  await call("control_relationship_memory", { action: "undo" }, "undo-once"); await call("control_relationship_memory", { action: "undo" }, "undo-once");
  expect((await call("read_relationship_memory", { subjectId: "obj-a" })).entries).toEqual([]);
  await call("update_relationship_memory", entry);
  const forget = await approve("forget", "obj-a"); await call("control_relationship_memory", forget);
  await expect(call("control_relationship_memory", { action: "undo" })).rejects.toThrow("NOTHING_TO_UNDO");
  await call("update_relationship_memory", entry); await call("control_relationship_memory", forget);
  expect((await call("read_relationship_memory", { subjectId: "obj-a" })).entries).toHaveLength(1);
  await call("control_relationship_memory", await approve("delete"));
  expect(await call("relationship_memory_status", {})).toMatchObject({ enabled: false, entries: 0 });
  await expect(call("control_relationship_memory", { action: "resume" })).rejects.toThrow("CONSENT_REQUIRED");
});
