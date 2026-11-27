import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { GeneralAgentError } from "./general-agent-store.js";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value);
}
const Sha = z.string().regex(/^[a-f0-9]{64}$/);
const Evidence = z.object({ trialId: z.string(), packageHash: Sha, status: z.literal("succeeded"), checksPassed: z.literal(true), quality: z.literal("not_scored"),
  failures: z.array(z.string()).length(0), childSessionId: z.string(), childRunId: z.string(), inputHash: Sha, transcriptHash: Sha,
  toolTrace: z.array(z.object({ stepKey: z.string(), tool: z.string(), status: z.string(), inputHash: Sha, receiptHash: Sha })),
  outputArtifacts: z.array(z.object({ id: z.string(), revision: z.number().int().positive(), sha256: Sha })),
}).passthrough();
const Ref = z.object({ workspaceId: z.string(), revision: z.number().int().positive(), path: z.string().optional() }).strict();
const invalid = () => new GeneralAgentError("SKILL_TRIAL_INTEGRITY", "技能试跑证据与实际执行记录不一致，未保存技能", 409);

/** A model's success text is not a certificate. Check the frozen child input,
 * transcript, tool receipts and committed parent report against the ledger. */
export async function readVerifiedSkillTrial(db: PoolClient, ownerId: string, sessionId: string, trialId: string, packageHash?: string, lock = false) {
  z.string().regex(/^trial-[a-f0-9]{48}$/).parse(trialId);
  const row = (await db.query(`SELECT *, slug AS id FROM agent_skill_trial WHERE slug=$1 AND owner_id=$2 AND parent_session_id=$3${lock ? " FOR SHARE" : ""}`, [trialId, ownerId, sessionId])).rows[0];
  if (!row) throw new GeneralAgentError("SKILL_TRIAL_NOT_FOUND", "试跑不存在或不属于当前会话", 404);
  if (row.status !== "succeeded") throw new GeneralAgentError("SKILL_TRIAL_NOT_PASSED", "技能样例尚未通过实际试跑，不能保存", 409);
  if (packageHash !== undefined && row.package_hash !== packageHash) throw new GeneralAgentError("SKILL_TRIAL_MISMATCH", "待保存内容与指定试跑版本不同，请重新试跑", 409);
  const parsed = Evidence.safeParse(row.evidence); const ref = Ref.safeParse(row.request?.packageRef);
  if (!parsed.success || !ref.success) throw invalid();
  const proof = parsed.data;
  if (proof.trialId !== trialId || proof.packageHash !== row.package_hash || proof.childSessionId !== row.child_session_id || proof.childRunId !== row.child_run_id || proof.inputHash !== hash(row.child_input)) throw invalid();
  const child = (await db.query("SELECT *, slug AS id FROM agent_run WHERE slug=$1 AND owner_id=$2 AND session_id=$3", [proof.childRunId, ownerId, proof.childSessionId])).rows[0];
  if (!child || child.status !== "succeeded" || child.cancel_requested || proof.transcriptHash !== hash(child.checkpoint.messages ?? [])) throw invalid();
  const inputs = (await db.query("SELECT payload FROM agent_input WHERE owner_id=$1 AND session_id=$2", [ownerId, proof.childSessionId])).rows;
  if (inputs.length !== 1 || canonical(inputs[0].payload) !== canonical(row.child_input)) throw invalid();
  const calls = (await db.query("SELECT logical_step_key,tool,status,input,receipt FROM agent_tool_call WHERE run_id=$1 ORDER BY created_at,slug", [proof.childRunId])).rows;
  if (calls.length !== proof.toolTrace.length || calls.some((call, index) => {
    const trace = proof.toolTrace[index]!;
    return trace.stepKey !== call.logical_step_key || trace.tool !== call.tool || trace.status !== call.status || trace.inputHash !== hash(call.input) || trace.receiptHash !== hash(call.receipt);
  })) throw invalid();
  for (const output of proof.outputArtifacts) {
    const file = (await db.query("SELECT storage_ref FROM agent_artifact WHERE slug=$1 AND revision=$2 AND owner_id=$3 AND session_id=$4 AND run_id=$5", [output.id, output.revision, ownerId, proof.childSessionId, proof.childRunId])).rows[0];
    if (file?.storage_ref?.sha256 !== output.sha256) throw invalid();
  }
  const parent = (await db.query("SELECT checkpoint FROM agent_run WHERE slug=$1 AND owner_id=$2 AND session_id=$3", [row.parent_run_id, ownerId, sessionId])).rows[0];
  const task = parent?.checkpoint?.externalTasks?.find((task: { stepKey: string; externalId: string; kind: string }) => task.stepKey === row.step_key && task.externalId === trialId && task.kind === "skill_trial");
  const receipt = (await db.query("SELECT receipt FROM agent_tool_call WHERE run_id=$1 AND logical_step_key=$2 AND tool='test_skill' AND status='succeeded'", [row.parent_run_id, row.step_key])).rows[0]?.receipt?.details;
  if (task?.state !== "succeeded" || !receipt?.checksPassed || receipt.trialId !== trialId || receipt.packageHash !== row.package_hash) throw new GeneralAgentError("SKILL_TRIAL_NOT_COMMITTED", "试跑报告尚未回到原会话，请等待完成回执", 409);
  const report = receipt.artifacts?.find((artifact: { kind: string }) => artifact.kind === "report");
  const artifact = report ? (await db.query("SELECT slug AS id,revision,metadata FROM agent_artifact WHERE slug=$1 AND revision=$2 AND owner_id=$3 AND session_id=$4 AND run_id=$5", [report.id, report.revision, ownerId, sessionId, row.parent_run_id])).rows[0] : undefined;
  if (artifact?.metadata?.trialId !== trialId || artifact.metadata.packageHash !== row.package_hash) throw invalid();
  const evidenceHash = createHash("sha256").update(canonical(row.evidence)).digest("hex");
  return { trialId, packageHash: row.package_hash as string, packageRef: ref.data, evidenceHash, childRunId: proof.childRunId,
    report: { id: artifact.id as string, revision: artifact.revision as number }, evidence: row.evidence as Record<string, unknown> };
}
