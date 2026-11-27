import { createHash } from "node:crypto";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { assessPersonaEvolution, personaAssessmentBasis, personaStageLabel, PERSONA_CAPABILITIES, PERSONA_STAGES, type PersonaAssessment } from "@skoob/engine-contracts";
import { generalTextResult, type GeneralCapability } from "@skoob/core";
import { GeneralAgentError, SkillLoader, type DatabasePool, type GeneralRunLease } from "@skoob/core/db";
import { readTemplateResource } from "../template-resource-store.js";
import { templateResourceAssessmentProfile } from "../template-resource-bundle.js";
import { invalidateCatalogResponseCache } from "../catalog-response-cache.js";

const Request = z.object({ target: z.object({ kind: z.enum(["resource", "user", "agent"]), id: z.string().min(1).max(256) }).strict(),
  samples: z.array(z.object({ runId: z.string().min(1).max(256), capability: z.enum(["task", "context", "planning", "retrieval", "strategy", "adaptation"]),
    quote: z.string().min(1).max(1000) }).strict()).min(1).max(12), questionId: z.string().optional() }).strict();
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function readPersonaAssessmentTarget(pool: DatabasePool, ownerId: string, target: z.infer<typeof Request>["target"]) {
  if (target.kind === "resource") {
    const resource = await readTemplateResource(target.id, ownerId);
    if (!resource || resource.ownerId !== ownerId || resource.type === "genre") throw new GeneralAgentError("NOT_YOUR_AGENT", "只能评定本人拥有的智能体", 403);
    return { profile: templateResourceAssessmentProfile(resource.bundle), kind: "role" as const, table: "agent_catalog", id: target.id, name: resource.name, resourceVersion: resource.version };
  }
  const table = target.kind === "user" ? "user_assistant" : "agent";
  await new SkillLoader(pool).assertAgentWriteable(ownerId, target.id);
  const row = (await pool.query(`SELECT * FROM ${table} WHERE uid=$1`, [target.id])).rows[0];
  if (!row) throw new GeneralAgentError("NOT_YOUR_AGENT", "智能体不存在", 404);
  const profile = target.kind === "user" ? { ...row.profile_extra?.evolvedProfile, name: row.name, persona: row.persona, bio: row.bio,
    behavior: row.behavior, skillAssetIds: row.profile_extra?.skillAssetIds } : { ...row.profile_extra, ...row, skillAssetIds: row.profile_extra?.skillAssetIds };
  return { profile, kind: target.kind === "user" ? "user" as const : row.kind === "setting" ? "setting" as const : "role" as const,
    table, id: row.id, name: row.name, resourceVersion: undefined };
}

export async function writePersonaAssessment(pool: DatabasePool, target: Awaited<ReturnType<typeof readPersonaAssessmentTarget>>, assessment: PersonaAssessment, lease?: GeneralRunLease) {
  const evolution = assessPersonaEvolution(target.profile, { kind: target.kind, assessment });
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    if (lease) {
      const active = await db.query("SELECT slug FROM agent_run WHERE slug=$1 AND owner_id=$2 AND lease_owner=$3 AND lease_epoch=$4 AND lease_until>clock_timestamp() AND status='running' AND NOT cancel_requested FOR UPDATE", [lease.id, lease.ownerId, lease.worker, lease.epoch]);
      if (!active.rowCount) throw new GeneralAgentError("LEASE_LOST", "任务执行权已变更，未保存能力评定", 409);
    }
    for (const [id, version] of Object.entries(assessment.methodVersions).sort(([a], [b]) => a.localeCompare(b))) {
      const method = (await db.query("SELECT version FROM asset WHERE id=$1 FOR SHARE", [id])).rows[0];
      if (method?.version !== version) throw new GeneralAgentError("ASSESSMENT_METHOD_CHANGED", "方法版本已改变，请重新验证", 409);
    }
    let current: Record<string, unknown>;
    if (target.table === "agent_catalog") {
      const file = (await db.query("SELECT content FROM asset_content WHERE asset_id=$1 AND path='template-resource.json' FOR SHARE", [target.id])).rows[0];
      if (!file) throw new GeneralAgentError("ASSESSMENT_PROFILE_CHANGED", "画像已不存在", 409);
      current = templateResourceAssessmentProfile(JSON.parse(file.content));
    } else {
      const row = (await db.query(`SELECT * FROM ${target.table} WHERE id=$1 FOR UPDATE`, [target.id])).rows[0];
      if (!row) throw new GeneralAgentError("ASSESSMENT_PROFILE_CHANGED", "画像已不存在", 409);
      current = target.table === "user_assistant" ? { ...row.profile_extra?.evolvedProfile, name: row.name, persona: row.persona, bio: row.bio,
        behavior: row.behavior, skillAssetIds: row.profile_extra?.skillAssetIds } : { ...row.profile_extra, ...row, skillAssetIds: row.profile_extra?.skillAssetIds };
    }
    if (personaAssessmentBasis(current) !== assessment.basis) throw new GeneralAgentError("ASSESSMENT_PROFILE_CHANGED", "画像能力已改变，请重新验证", 409);
    if (target.table === "agent_catalog") await db.query(`UPDATE agent_catalog SET audit_report=jsonb_set(COALESCE(audit_report,'{}'),'{capabilityAssessment}',$2::jsonb) || jsonb_build_object('purpose',$4::text),evolution_stage=$3,updated_at=now() WHERE asset_id=$1`, [target.id, JSON.stringify(assessment), evolution.stage, target.profile.purpose === "advisor" ? "advisor" : "character"]);
    else await db.query(`UPDATE ${target.table} SET profile_extra=jsonb_set(profile_extra,'{capabilityAssessment}',$2::jsonb),updated_at=now() WHERE id=$1`, [target.id, JSON.stringify(assessment)]);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
  invalidateCatalogResponseCache();
  return evolution;
}

/** 复用真实聊天轨迹与确认问题：没有样例/用户核对就不由模型自行宣布升级。 */
export function createPersonaEvolutionCapability(pool: DatabasePool, lease: GeneralRunLease, host: {
  assertActive(): Promise<unknown>; question(input: { callId: string; question: string; options: string[]; verificationDigest?: string }): Promise<{ questionId: string }>;
}): GeneralCapability {
  return { available: true, effect: "private_write", replaySafe: true, tool: {
    name: "assess_persona_capabilities", label: "评定智能体能力",
    description: `根据本人智能体实际完成的聊天样例评定${PERSONA_STAGES.slice(0, 3).map(stage => stage.label).join("／")}。先列每项能力、真实runId和输出原句，服务器核对当前画像、关联方法版本和执行轨迹；用户确认效果后携带questionId再调用才保存。字段完整、记忆条数或模型自称不升级。可重复评定、降级；改善方法仍走原test_skill/save_skill和技能绑定流程。`,
    parameters: zodToJsonSchema(Request, { $refStrategy: "none" }) as GeneralCapability["tool"]["parameters"],
    execute: async (callId, raw, signal) => {
      signal?.throwIfAborted(); await host.assertActive(); const args = Request.parse(raw);
      const target = await readPersonaAssessmentTarget(pool, lease.ownerId, args.target);
      const methodIds: string[] = target.profile.skillAssetIds ?? [];
      if (methodIds.length) await new SkillLoader(pool).validateSkillAssetIds(lease.ownerId, methodIds);
      const methods = methodIds.length ? (await pool.query("SELECT id::text,version FROM asset WHERE id=ANY($1::bigint[])", [methodIds])).rows : [];
      if (methods.length !== methodIds.length) throw new GeneralAgentError("ASSESSMENT_METHOD_MISSING", "绑定方法已不存在，请修复后重新验证", 409);
      const methodVersions = Object.fromEntries(methods.map(method => [method.id, method.version]));
      const evidence: string[] = [];
      const samples: NonNullable<PersonaAssessment["samples"]> = [];
      for (const sample of args.samples) {
        const run = (await pool.query("SELECT status,checkpoint FROM agent_run WHERE slug=$1 AND owner_id=$2", [sample.runId, lease.ownerId])).rows[0];
        if (run?.status !== "succeeded") throw new GeneralAgentError("ASSESSMENT_SAMPLE_UNFINISHED", "能力样例尚未真实完成", 409);
        const input = (await pool.query("SELECT payload FROM agent_input WHERE run_id=$1 AND owner_id=$2 ORDER BY created_at", [sample.runId, lease.ownerId])).rows;
        const selected = input.some(row => row.payload.capabilityRefs.some((ref: { kind: string; id: string }) =>
          args.target.kind === "resource" ? ref.kind === "template-resource" && ref.id === `template-resource:${args.target.id}:${target.resourceVersion}`
            : ref.id === args.target.id));
        if (!selected) throw new GeneralAgentError("ASSESSMENT_SAMPLE_IDENTITY", "该样例没有选用此智能体，不能归作它的能力", 409);
        const messages = run.checkpoint.messages ?? [];
        const output = messages.filter((message: any) => message.role === "assistant").flatMap((message: any) => message.content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
        if (!output.includes(sample.quote)) throw new GeneralAgentError("ASSESSMENT_SAMPLE_QUOTE", "样例引用不在实际输出中", 409);
        const calls = (await pool.query("SELECT tool,receipt FROM agent_tool_call WHERE run_id=$1 AND status='succeeded'", [sample.runId])).rows;
        for (const [id, version] of Object.entries(methodVersions)) {
          if (!calls.some(call => call.tool === "load_skill" && call.receipt?.details?.assetId === id && call.receipt.details.version === version))
            throw new GeneralAgentError("ASSESSMENT_METHOD_CHANGED", "样例未使用当前关联方法版本，请重新验证", 409);
        }
        if (sample.capability === "retrieval" && !calls.some(call => ["read_skill_resource", "read_attachment", "search_attachment", "web_search", "fetch_url"].includes(call.tool)))
          throw new GeneralAgentError("ASSESSMENT_RETRIEVAL_MISSING", "样例没有实际读取资料或工具依据", 409);
        if (sample.capability === "adaptation" && messages.filter((message: any) => message.role === "user").length < 2)
          throw new GeneralAgentError("ASSESSMENT_FEEDBACK_MISSING", "样例缺少用户反馈后的协作过程", 409);
        evidence.push(hash([sample, run.checkpoint.messages, calls]));
        samples.push({ runId: sample.runId, capability: sample.capability, transcriptHash: hash(run.checkpoint.messages), quoteHash: hash(sample.quote) });
      }
      const assessment: PersonaAssessment = { basis: personaAssessmentBasis(target.profile), checks: [...new Set(args.samples.map(sample => sample.capability))],
        methodVersions, samples, evidenceRef: `general-samples:${hash(evidence)}`, assessedAt: new Date().toISOString() };
      const evolution = assessPersonaEvolution(target.profile, { kind: target.kind, assessment });
      const verificationDigest = hash([assessment.basis, assessment.methodVersions, evidence]);
      const question = `请核对 ${target.name} 的这些样例是否确实提供了对应效果：\n${args.samples.map(sample => `${PERSONA_CAPABILITIES[sample.capability]}：${sample.quote.slice(0, 200)}`).join("\n")}\n按当前能力拟评为${personaStageLabel(evolution.stage)}。验证范围是这些样例，不代表所有任务质量。`;
      if (!args.questionId) return generalTextResult({ status: "waiting_user", ...await host.question({ callId, question, verificationDigest, options: ["这些效果已验证，保存评定", "未通过，继续改进"] }), question, options: ["这些效果已验证，保存评定", "未通过，继续改进"], evolution });
      const approval = (await pool.query("SELECT checkpoint FROM agent_run WHERE slug=$1 AND owner_id=$2", [lease.id, lease.ownerId])).rows[0]?.checkpoint.question;
      if (approval?.questionId !== args.questionId || approval.question !== question || approval.verificationDigest !== verificationDigest || approval.state !== "answered" || approval.selectedOption !== 0)
        throw new GeneralAgentError("ASSESSMENT_NOT_CONFIRMED", "用户尚未确认这些效果，或画像/方法/样例已变更", 409);
      await host.assertActive();
      return generalTextResult({ status: "succeeded", evolution: await writePersonaAssessment(pool, target, assessment, lease), evidenceRef: assessment.evidenceRef });
    },
  } };
}
