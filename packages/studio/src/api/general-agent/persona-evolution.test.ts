import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, expect, it } from "vitest";
import { GeneralAgentStore, syncUserFromSub2api, upsertUserAvatar, readUserAvatar, setUserAssistantProfileExtraKey, upsertCapability } from "@skoob/core/db";
import { generalTextResult, type AgentMessageInput } from "@skoob/core";
import { PERSONA_CAPABILITIES, personaAssessmentBasis } from "@skoob/engine-contracts";
import { createPgCatalogSchema, type PgCatalogSchema } from "../test-helpers/pg-store.js";
import { createPersonaEvolutionCapability, readPersonaAssessmentTarget, writePersonaAssessment } from "./persona-evolution.js";
let pg: PgCatalogSchema;
beforeAll(async () => { pg = await createPgCatalogSchema("persona_assessment"); }, 60000);
afterAll(async () => { await pg?.cleanup(); });

async function setup() {
  const owner = randomUUID(); await syncUserFromSub2api({ id: owner });
  const avatar = await upsertUserAvatar({ userId: owner, name: "协作顾问", persona: "先核对情境再给方案", bio: "有依据的专业协作", style: "清楚解释选择和代价" });
  await setUserAssistantProfileExtraKey(avatar.uid, "userConfigured", true);
  const store = new GeneralAgentStore(pg.pool), { sessionId } = await store.createSession(owner, randomUUID());
  const input: AgentMessageInput = { messageId: randomUUID(), sessionId, parts: [{ type: "text", text: "请以协作顾问分析这份资料" }], model: { service: "fixture", model: "fixture" },
    capabilityRefs: [{ kind: "user-agent", id: avatar.uid }], selectedSkillAssetIds: [], selectedAgentAssetIds: [], creationStrategy: "coding" };
  const source = await store.submitMessage(owner, input), sourceLease = (await store.claimRun(source.runId, "source-worker", 60000))!;
  const checks = Object.keys(PERSONA_CAPABILITIES) as Array<keyof typeof PERSONA_CAPABILITIES>;
  const output = checks.map(check => `${PERSONA_CAPABILITIES[check]}：实际样例输出`).join("\n");
  await store.saveRunCheckpoint(sourceLease, { messages: [{ role: "user", content: "初始目标" }, { role: "assistant", content: [{ type: "text", text: output }] },
    { role: "user", content: "请根据新情况调整" }, { role: "assistant", content: [{ type: "text", text: output }] }] }, [input.messageId]);
  const call = await store.prepareTool(sourceLease, { stepKey: "read-evidence", tool: "read_attachment", input: {}, sideEffect: false });
  await store.startTool(sourceLease, call.id); await store.finishTool(sourceLease, call.id, { status: "succeeded", receipt: generalTextResult({ content: "夹具资料证据" }) });
  await store.finishRun(sourceLease, { status: "succeeded", summary: "样例完成" });
  const assessmentInput = { ...input, messageId: randomUUID(), parts: [{ type: "text" as const, text: "请评定协作顾问的能力" }] };
  const submitted = await store.submitMessage(owner, assessmentInput), lease = (await store.claimRun(submitted.runId, "assessment-worker", 60000))!;
  const capability = createPersonaEvolutionCapability(pg.pool, lease, { assertActive: () => store.readRun(lease), question: question => store.recordQuestion(lease, question) });
  const args = { target: { kind: "user", id: avatar.uid }, samples: checks.map(check => ({ runId: source.runId, capability: check, quote: `${PERSONA_CAPABILITIES[check]}：实际样例输出` })) };
  return { owner, avatar, store, lease, assessmentInput, capability, args };
}
it("needs completed identity-matched samples and real confirmation; profile fields and experience counts never upgrade", async () => {
  const { owner, avatar, store, lease, assessmentInput, capability, args } = await setup();
  expect((await readUserAvatar(owner))!.profileExtra.evolution).toMatchObject({ stage: 1 });
  const pending = (await capability.tool.execute("propose", args)).details as any;
  expect(pending).toMatchObject({ status: "waiting_user", evolution: { stage: 3 } });
  await expect(capability.tool.execute("invent-confirmation", { ...args, questionId: pending.questionId })).rejects.toThrow("尚未确认");
  const question = (await store.readRun(lease)).checkpoint.question as any;
  await store.answerQuestion(owner, lease.id, pending.questionId, question.revision, { ...assessmentInput, messageId: randomUUID(), parts: [{ type: "text", text: "这些效果已验证，保存评定" }] }, 0);
  expect((await capability.tool.execute("apply", { ...args, questionId: pending.questionId })).details).toMatchObject({ status: "succeeded", evolution: { stage: 3 } });
  expect((await readUserAvatar(owner))!.profileExtra.evolution).toMatchObject({ stage: 3 });
  await expect(readPersonaAssessmentTarget(pg.pool, "another-owner", { kind: "user", id: avatar.uid })).rejects.toThrow("不可编辑");
  await expect(capability.tool.execute("fake-output", { ...args, samples: [{ ...args.samples[0], quote: "并不存在的成功输出" }] })).rejects.toThrow("实际输出");
});
it("checks the current basis atomically and preserves accepted ability for new methods and downgrades only when the method is removed", async () => {
  const { owner, avatar } = await setup();
  const id = await upsertCapability({ type: "skill", id: "owned-method", title: "方法", creatorUserId: owner, visibility: "private", files: [{ path: "SKILL.md", content: "逐步核对资料，再解释选择。" }] });
  await setUserAssistantProfileExtraKey(avatar.uid, "skillAssetIds", [id]);
  const target = await readPersonaAssessmentTarget(pg.pool, owner, { kind: "user", id: avatar.uid });
  const proof = { basis: personaAssessmentBasis(target.profile), checks: Object.keys(PERSONA_CAPABILITIES) as Array<keyof typeof PERSONA_CAPABILITIES>,
    evidenceRef: "fixture:trusted-acceptance", assessedAt: "2026-10-14", methodVersions: { [id!]: 1 } };
  await writePersonaAssessment(pg.pool, target, proof); expect((await readUserAvatar(owner))!.profileExtra.evolution).toMatchObject({ stage: 3 });
  await pg.pool.query("UPDATE asset_content SET content=content WHERE asset_id=$1", [id]);
  expect((await readUserAvatar(owner))!.profileExtra.evolution).toMatchObject({ stage: 3 });
  await pg.pool.query("UPDATE asset_content SET content=$2 WHERE asset_id=$1", [id, "方法已修改，须重新验证。"]);
  expect((await readUserAvatar(owner))!.profileExtra.evolution).toMatchObject({ stage: 3, missing: ["新增或调整的能力待复核，既有能力保留"] });
  await pg.pool.query("UPDATE user_assistant SET behavior='只提供摘要' WHERE uid=$1", [avatar.uid]);
  await expect(writePersonaAssessment(pg.pool, target, proof)).rejects.toThrow("能力已改变");
  await setUserAssistantProfileExtraKey(avatar.uid, "skillAssetIds", []);
  expect((await readUserAvatar(owner))!.profileExtra.evolution).toMatchObject({ stage: 1 });
});
