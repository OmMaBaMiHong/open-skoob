import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { beforeAll, afterAll, expect, it } from "vitest";
import { GeneralAgentStore } from "../db/general-agent-store.js";
import type { GeneralQuestionAction } from "../agent/general/contracts.js";
let pool: Pool; let store: GeneralAgentStore;
beforeAll(() => {
  const url = new URL(process.env.SKOOB_DATABASE_URL!);
  if (!url.searchParams.get("options")?.includes("search_path=")) throw new Error("Isolated schema required");
  pool = new Pool({ connectionString: url.toString() }); store = new GeneralAgentStore(pool);
});
afterAll(async () => { await pool?.end(); });
async function fixture() {
  const owner = randomUUID(); const { sessionId } = await store.createSession(owner, randomUUID());
  const input = { sessionId, messageId: randomUUID(), parts: [{ type: "text" as const, text: "帮我创作小说" }], model: { service: "fixture", model: "chosen:free" },
    selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" as const };
  const { runId } = await store.submitMessage(owner, input); const lease = (await store.claimRun(runId, "worker", 60_000))!;
  await store.consumeInputs(lease);
  const action: GeneralQuestionAction = { kind: "novel_creation", proposalId: randomUUID(), digest: "a".repeat(64), intent: {
    title: "雨桥", genre: "悬疑", instruction: "写一部雨桥悬疑小说", platform: "qidian", language: "zh", targetChapters: 10, chapterWordCount: 2000,
    templateIds: [], strategy: "fast", model: input.model, creationMode: "guided",
  } };
  const q = await store.recordQuestion(lease, { callId: "proposal", question: "确认意图", options: ["确认并开始", "先修改"], action });
  await store.pauseRun(lease, "waiting_user", "等待确认");
  return { owner, sessionId, input, runId, lease, action, q };
}
it("requires a real bound user selection and restores the exact approved intent after restart", async () => {
  const f = await fixture();
  const response = { ...f.input, messageId: randomUUID(), parts: [{ type: "text", text: "确认并开始" }] };
  await store.answerQuestion(f.owner, f.runId, f.q.questionId, f.q.revision, response, 0);
  const restarted = (await new GeneralAgentStore(pool).claimRun(f.runId, "restarted", 60_000))!;
  expect(await store.readApprovedAction(restarted, f.action.proposalId)).toEqual(f.action);
  // 唯一已确认意图：模型引用错 proposalId 时自愈采用（内容永远是用户确认的那份，无注入面）。
  expect(await store.readApprovedAction(restarted, "invented")).toEqual(f.action);
  // 已消费的确认卡：同 id 重发幂等返回（不换选项、不重触发）；哈希拒绝已按裁决移除。
  const again = await store.answerQuestion(f.owner, f.runId, f.q.questionId, f.q.revision, response, 1);
  expect(again.runId).toBe(f.runId);
});
it("does not treat free text, a rejection, or a stale card as confirmation", async () => {
  for (const selected of [undefined, 1]) {
    const f = await fixture();
    await expect(store.answerQuestion(f.owner, f.runId, f.q.questionId, f.q.revision + 1, { ...f.input, messageId: randomUUID() }, 0)).rejects.toMatchObject({ code: "QUESTION_CHANGED" });
    await store.answerQuestion(f.owner, f.runId, f.q.questionId, f.q.revision, { ...f.input, messageId: randomUUID() }, selected);
    const lease = (await store.claimRun(f.runId, "after-answer", 60_000))!;
    await expect(store.readApprovedAction(lease, f.action.proposalId)).rejects.toMatchObject({ code: "ACTION_NOT_CONFIRMED" });
  }
});
it("rejects cross-owner approval", async () => {
  const f = await fixture(); const response = { ...f.input, messageId: randomUUID() };
  await expect(store.answerQuestion("stranger", f.runId, f.q.questionId, f.q.revision, response, 0)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await store.readSnapshot(f.owner, f.sessionId)).runs[0]?.status).toBe("waiting_user");
});
it("confirms the intent with the user's current model, strategy and mode without requiring another card", async () => {
  const f = await fixture();
  const response = { ...f.input, messageId: randomUUID(), model: { service: "other", model: "chosen" }, creationStrategy: "simulate", creationMode: "conversation" };
  await store.answerQuestion(f.owner, f.runId, f.q.questionId, f.q.revision, response, 0);
  const lease = (await store.claimRun(f.runId, "current-selection", 60_000))!;
  expect(await store.readApprovedAction(lease, f.action.proposalId)).toMatchObject({
    intent: { title: "雨桥", model: response.model, strategy: "simulate", creationMode: "conversation" },
  });
});

it("recovers an idempotent persisted question without creating a second card", async () => {
  const owner = randomUUID(); const { sessionId } = await store.createSession(owner, randomUUID());
  const { runId } = await store.submitMessage(owner, { sessionId, messageId: randomUUID(), parts: [{ type: "text", text: "创建小说" }],
    model: { service: "fixture", model: "fixture" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
  const old = (await store.claimRun(runId, "old", 60_000))!;
  const input = { stepKey: "question-1", tool: "request_user_input", input: { question: "确认规模" }, sideEffect: true, replaySafe: true };
  const call = await store.prepareTool(old, input); await store.startTool(old, call.id);
  const question = await store.recordQuestion(old, { callId: input.stepKey, question: "确认规模" });
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  await store.recoverExpiredRuns();
  const recovered = (await store.claimRun(runId, "new", 60_000))!;
  expect(recovered).not.toBeNull();
  expect((await store.prepareTool(recovered, input)).status).toBe("prepared");
  expect(await store.recordQuestion(recovered, { callId: input.stepKey, question: "确认规模" })).toEqual(question);
  expect((await store.readEvents(owner, sessionId)).filter(event => event.type === "question")).toHaveLength(1);
});
