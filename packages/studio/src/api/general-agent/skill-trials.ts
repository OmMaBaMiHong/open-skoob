import { createHash } from "node:crypto";
import { zodToJsonSchema } from "zod-to-json-schema";
import { z } from "zod";
import { buildGeneralPrompt, createAttachmentTools, createGeneralQuestionTool, generalTextResult, validateSkillPackage,
  type AgentMessageInput, type GeneralCapability, type ResourceRef } from "@skoob/core";
import { GeneralAgentError, type GeneralRun, type GeneralRunLease, type GeneralExternalTask, type GeneralExternalObservation } from "@skoob/core/db";
import { readGeneralSkillWorkspace } from "./skill-workspace.js";
import type { GeneralWorkspaceService } from "./workspace-service.js";
import type { RunnerScope } from "./runner-client.js";

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value);
}
const Path = z.string().min(1).max(512).refine(path => !/[\\:\x00-\x1f\x7f]/.test(path) && path.split("/").every(part => part && part !== "." && part !== ".."));
const Request = z.object({
  packageRef: z.object({ workspaceId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), revision: z.number().int().positive(), path: Path.optional() }).strict(),
  sample: z.object({ prompt: z.string().trim().min(1).max(16000), resources: z.array(z.object({ kind: z.enum(["attachment", "artifact"]), id: z.string().min(1).max(256), revision: z.number().int().positive() }).strict()).max(8).default([]) }).strict(),
  checks: z.object({ responseIncludes: z.array(z.string().min(1).max(1000)).max(20).default([]), files: z.array(z.object({ path: Path, includes: z.string().max(1000).optional() }).strict()).max(20).default([]) }).strict(),
}).strict().refine(value => value.checks.responseIncludes.length + value.checks.files.length > 0, "试跑需要具体样例断言");
type TrialRequest = z.infer<typeof Request>;
type SampleResource = { ref: ResourceRef; sha256: string; filename: string; encoding?: string };
type Trial = { id: string; owner_id: string; parent_session_id: string; parent_run_id: string; step_key: string; request_hash: string;
  request: TrialRequest & { model: AgentMessageInput["model"]; creationStrategy: AgentMessageInput["creationStrategy"] }; package_hash: string;
  sample_resources: SampleResource[]; child_session_id: string; child_run_id: string | null; child_input: AgentMessageInput | null;
  status: "preparing" | "running" | "succeeded" | "failed" | "cancelled"; evidence: Record<string, unknown> | null };


/** Trials use the same persistent worker and external-task ledger as user runs.
 * No child receives the parent's transcript, subscription list or workspace. */
export class GeneralSkillTrialService {
  constructor(readonly workspace: GeneralWorkspaceService) {}
  private get pool() { return this.workspace.pool; }
  private get store() { return this.workspace.store; }
  private scope(trial: Trial): RunnerScope { return { ownerId: trial.owner_id, sessionId: trial.child_session_id }; }
  private tools(scope: RunnerScope): string[] {
    return ["list_attachments", "get_document_outline", "read_attachment", "search_attachment", "request_user_input",
      ...this.workspace.capabilities(scope as GeneralRunLease).filter(capability => capability.tool.name !== "workspace_restore").map(capability => capability.tool.name)];
  }
  private async candidate(scope: RunnerScope, ref: TrialRequest["packageRef"]) {
    const result = validateSkillPackage(await readGeneralSkillWorkspace(this.workspace.checkpoints, scope, ref), { availableTools: this.tools(scope) });
    if (!result.valid) throw new GeneralAgentError("INVALID_SKILL_PACKAGE", `技能包尚不能试跑：${result.issues.map(issue => issue.code).join(", ")}`, 400);
    return result;
  }
  private async sample(scope: RunnerScope, ref: ResourceRef) {
    if (ref.kind === "artifact") {
      const file = await this.workspace.artifacts.read(scope.ownerId, scope.sessionId, ref.id, ref.revision);
      return { bytes: file.bytes, sha256: file.sha256, filename: file.filename };
    }
    const file = await this.workspace.attachments.original(scope.ownerId, scope.sessionId, ref.id, ref.revision);
    return { bytes: file.bytes, sha256: hash(file.bytes), filename: file.attachment.filename,
      ...(file.attachment.encoding ? { encoding: file.attachment.encoding } : {}) };
  }
  capability(lease: GeneralRunLease, input: AgentMessageInput): GeneralCapability {
    return { available: true, effect: "private_write", replaySafe: true,
      preflight: async raw => {
        const args = Request.parse(raw); await this.store.readRun(lease); await this.candidate(lease, args.packageRef);
        for (const ref of args.sample.resources) await this.sample(lease, ref);
      },
      tool: { name: "test_skill", label: "试跑技能", description: "在独立会话中试跑已保存工作区固定版本的Skill包，只复制指定样例材料。先给出具体样例和可检查的响应/输出文件断言。使用当前选择的模型，返回真实轨迹；不保存或启用Skill，样例通过不代表通用质量已验证。试跑支持附件读取与隔离代码工具，其他声明工具不可用会明确拒绝。",
        parameters: zodToJsonSchema(Request, { $refStrategy: "none" }) as GeneralCapability["tool"]["parameters"],
        execute: async (callId, raw, signal) => {
          signal?.throwIfAborted(); const args = Request.parse(raw);
          const candidate = await this.candidate(lease, args.packageRef);
          const resources: SampleResource[] = [];
          for (const ref of args.sample.resources) { const { bytes: _, ...file } = await this.sample(lease, ref); resources.push({ ref, ...file }); }
          const request = { ...args, model: input.model, creationStrategy: input.creationStrategy };
          const requestHash = hash(JSON.stringify({ request, resources, packageHash: candidate.packageHash }));
          const id = `trial-${hash(JSON.stringify([lease.id, callId])).slice(0, 48)}`;
          await this.store.readRun(lease);
          const { sessionId } = await this.store.createSession(lease.ownerId, id);
          const db = await this.pool.connect();
          try {
            await db.query("BEGIN");
            const active = await db.query(`SELECT slug AS id FROM agent_run WHERE slug=$1 AND owner_id=$2 AND session_id=$3 AND lease_owner=$4
              AND lease_epoch=$5 AND lease_until>clock_timestamp() AND status='running' AND NOT cancel_requested FOR UPDATE`, [lease.id, lease.ownerId, lease.sessionId, lease.worker, lease.epoch]);
            if (!active.rowCount) throw new GeneralAgentError("LEASE_LOST", "试跑任务执行权已变化");
            const saved = await db.query(`INSERT INTO agent_skill_trial(slug,owner_id,parent_session_id,parent_run_id,step_key,request_hash,request,package_hash,sample_resources,child_session_id)
              VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(parent_run_id,step_key) DO UPDATE SET updated_at=agent_skill_trial.updated_at
              WHERE agent_skill_trial.request_hash=EXCLUDED.request_hash RETURNING slug AS id`, [id, lease.ownerId, lease.sessionId, lease.id, callId, requestHash, request, candidate.packageHash, JSON.stringify(resources), sessionId]);
            if (!saved.rowCount) throw new GeneralAgentError("IDEMPOTENCY_CONFLICT", "同一试跑不能替换样例或技能包");
            await db.query("COMMIT");
          } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
          await this.store.recordExternalTask(lease, { stepKey: callId, kind: "skill_trial", externalId: id, resourceId: id, metadata: { packageHash: candidate.packageHash } });
          return generalTextResult({ status: "waiting_external", trialId: id, packageHash: candidate.packageHash, summary: "技能试跑已登记，等待独立会话的真实结果" });
        },
      },
    };
  }

  private async parentActive(trial: Trial) {
    await this.store.assertExternalDispatchActive(trial.owner_id, trial.parent_run_id, trial.id);
  }
  async prepare(lease: GeneralRunLease, input: AgentMessageInput): Promise<{ systemPrompt: string; capabilities: GeneralCapability[] } | null> {
    const row = (await this.pool.query<Trial>("SELECT *, slug AS id FROM agent_skill_trial WHERE owner_id=$1 AND child_session_id=$2", [lease.ownerId, lease.sessionId])).rows[0];
    if (!row) return null;
    await this.parentActive(row);
    if (!row.child_input || canonical(input.parts) !== canonical(row.child_input.parts)
      || input.messageId !== row.child_input.messageId || input.model.service !== row.request.model.service || input.model.model !== row.request.model.model
      || input.selectedSkillAssetIds.length || input.selectedAgentAssetIds.length || input.capabilityRefs.length || input.creationStrategy !== row.request.creationStrategy) {
      throw new GeneralAgentError("TRIAL_INPUT_CHANGED", "试跑输入已变化，请重新创建样例试跑");
    }
    if (!["preparing", "running"].includes(row.status)) throw new GeneralAgentError("TRIAL_FINISHED", "试跑已经结束，不能继续修改证据");
    const candidate = await this.candidate({ ownerId: row.owner_id, sessionId: row.parent_session_id }, row.request.packageRef);
    if (candidate.packageHash !== row.package_hash) throw new GeneralAgentError("SKILL_INTEGRITY", "试跑技能包内容不一致");
    const candidatePaths = new Set(candidate.files.map(file => file.path));
    const capabilities = [...createAttachmentTools(this.workspace.attachments, lease.ownerId, lease.sessionId), ...this.workspace.capabilities(lease).filter(capability => capability.tool.name !== "workspace_restore"),
      createGeneralQuestionTool((question, callId) => this.store.recordQuestion(lease, { ...question, callId }))].map(capability => ({ ...capability,
      preflight: async (args: unknown) => {
        await this.parentActive(row);
        if (["workspace_write", "workspace_patch", "workspace_import"].includes(capability.tool.name) && candidatePaths.has((args as { path: string }).path)) {
          throw new GeneralAgentError("TRIAL_CANDIDATE_READONLY", "试跑不能修改候选原文件，请由原会话修复后重新试跑");
        }
        await capability.preflight?.(args);
      },
      tool: { ...capability.tool, execute: async (...args: Parameters<typeof capability.tool.execute>) => { await this.parentActive(row); return capability.tool.execute(...args); } },
    }));
    const systemPrompt = buildGeneralPrompt({ attachments: await this.workspace.attachments.list(lease.ownerId, lease.sessionId),
      capabilities: capabilities.map(capability => ({ name: capability.tool.name, description: capability.tool.description })), creationStrategy: input.creationStrategy, skills: [] })
      + `\n\n这是隔离的技能样例任务。按以下候选SKILL.md实际完成用户样例，不要自评通过或只复述方法。候选包已复制到当前工作区 ${this.workspace.workspaceId(lease)} 的根目录，可按需读取资源。不要修改候选原文件；需要修复时说明失败原因，由原会话修复后重新试跑。脚本型需要实际执行并查看结果。\n\n`
      + candidate.files.find(file => file.path === "SKILL.md")!.content;
    return { systemPrompt, capabilities };
  }

  private async provision(trial: Trial) {
    const scope = this.scope(trial); const parent = { ownerId: trial.owner_id, sessionId: trial.parent_session_id };
    const candidate = await this.candidate(parent, trial.request.packageRef);
    if (candidate.packageHash !== trial.package_hash) throw new GeneralAgentError("SKILL_INTEGRITY", "候选技能包校验失败");
    const workspaceId = this.workspace.workspaceId(scope);
    const files = candidate.files.map(file => { const bytes = Buffer.from(file.content); return { path: file.path, data: bytes.toString("base64"), sha256: hash(bytes), byteLength: bytes.length, executable: false }; });
    await this.parentActive(trial);
    await this.pool.query(`INSERT INTO agent_workspace(slug,owner_id,session_id,runner_id,status) VALUES($1,$2,$3,$4,'creating') ON CONFLICT(slug) DO NOTHING`, [workspaceId, scope.ownerId, scope.sessionId, this.workspace.runner.identity]);
    const restored = await this.workspace.runner.recover(scope, workspaceId, { requestId: trial.id, revision: 1, snapshot: { version: 1, files, byteLength: files.reduce((sum, file) => sum + file.byteLength, 0) } });
    await this.workspace.checkpoints.persist(scope, restored);
    const refs: ResourceRef[] = [];
    for (const [index, source] of trial.sample_resources.entries()) {
      await this.parentActive(trial);
      const file = await this.sample(parent, source.ref);
      if (file.sha256 !== source.sha256) throw new GeneralAgentError("STORAGE_INTEGRITY", "试跑样例原件已变化");
      async function* bytes() { yield file.bytes; }
      const attachment = await this.workspace.attachments.upload(scope.ownerId, scope.sessionId, { clientUploadId: `${trial.id}-${index}`, filename: source.filename, stream: bytes(), ...(source.encoding ? { encoding: source.encoding } : {}) });
      await this.workspace.attachments.parse(scope.ownerId, scope.sessionId, attachment.id, attachment.revision, source.encoding);
      refs.push({ kind: "attachment", id: attachment.id, revision: attachment.revision });
    }
    const input: AgentMessageInput = { messageId: trial.id, sessionId: scope.sessionId, parts: [{ type: "text", text: trial.request.sample.prompt }, ...refs.map(ref => ({ type: "resource" as const, ref }))],
      model: trial.request.model, creationStrategy: trial.request.creationStrategy, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [] };
    await this.parentActive(trial);
    // Publish the frozen input before queueing: a worker may claim immediately.
    await this.pool.query("UPDATE agent_skill_trial SET child_input=$2,updated_at=now() WHERE slug=$1 AND child_run_id IS NULL", [trial.id, input]);
    const submitted = await this.store.submitMessage(scope.ownerId, input);
    await this.pool.query("UPDATE agent_run SET parent_run_id=$2 WHERE slug=$1 AND owner_id=$3 AND session_id=$4", [submitted.runId, trial.parent_run_id, scope.ownerId, scope.sessionId]);
    await this.pool.query("UPDATE agent_skill_trial SET child_run_id=$2,status='running',updated_at=now() WHERE slug=$1", [trial.id, submitted.runId]);
  }

  async observe(run: GeneralRun, task: GeneralExternalTask): Promise<GeneralExternalObservation | null> {
    if (task.kind !== "skill_trial") return null;
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const trial = (await db.query<Trial>("SELECT *, slug AS id FROM agent_skill_trial WHERE slug=$1 AND owner_id=$2 AND parent_session_id=$3 AND parent_run_id=$4 AND step_key=$5 FOR UPDATE", [task.externalId, run.ownerId, run.sessionId, run.id, task.stepKey])).rows[0];
      if (!trial || trial.package_hash !== task.metadata.packageHash) throw new GeneralAgentError("TRIAL_NOT_FOUND", "试跑记录与原任务不匹配", 404);
      // Use another connection for IO writes; release the row transaction before
      // provisioning, which has stable IDs at every boundary and can be replayed.
      await db.query("COMMIT");
      let snapshot = await this.store.readSnapshot(run.ownerId, trial.child_session_id);
      const recordedInput = (await this.pool.query("SELECT run_id FROM agent_input WHERE owner_id=$1 AND session_id=$2 AND message_id=$3", [trial.owner_id, trial.child_session_id, trial.id])).rows[0];
      const child = snapshot.runs.find(item => item.id === (trial.child_run_id ?? recordedInput?.run_id));
      if (child && !trial.child_run_id) {
        await this.pool.query("UPDATE agent_skill_trial SET child_run_id=$2,updated_at=now() WHERE slug=$1 AND child_run_id IS NULL", [trial.id, child.id]);
        trial.child_run_id = child.id;
      }
      if (!child && trial.evidence && ["succeeded", "failed", "cancelled"].includes(trial.status)) {
        return { state: trial.status as "succeeded" | "failed" | "cancelled", summary: "返回原技能试跑的终态回执，没有重新运行", receipt: generalTextResult(trial.evidence) };
      }
      if (run.cancelRequested || child?.status === "waiting_user") {
        if (child && !["succeeded", "failed", "cancelled"].includes(child.status)) {
          await this.store.requestCancel(run.ownerId, child.id);
          snapshot = await this.store.readSnapshot(run.ownerId, trial.child_session_id);
          if (!snapshot.runs.every(item => ["succeeded", "failed", "cancelled"].includes(item.status))) return { state: "running", summary: "正在停止原技能试跑及其外部任务" };
        }
        const status = run.cancelRequested ? "cancelled" : "failed";
        const evidence = { trialId: trial.id, packageHash: trial.package_hash, status, checksPassed: false, quality: "not_scored", failures: [run.cancelRequested ? "CANCELLED" : "SAMPLE_NEEDS_INPUT"] };
        await this.pool.query("UPDATE agent_skill_trial SET status=$2,evidence=$3,updated_at=now() WHERE slug=$1", [trial.id, status, evidence]);
        return { state: status, summary: run.cancelRequested ? "技能试跑已停止" : "样例缺少必要输入，试跑未通过", receipt: generalTextResult(evidence) };
      }
      if (!child) {
        try { await this.provision(trial); }
        catch (error) {
          if (!(error instanceof GeneralAgentError) || !["ATTACHMENT_FAILED", "SKILL_INTEGRITY", "INVALID_SKILL_PACKAGE", "SKILL_ENCODING_UNSUPPORTED"].includes(error.code)) throw error;
          const evidence = { trialId: trial.id, packageHash: trial.package_hash, status: "failed", checksPassed: false, quality: "not_scored", failures: [error.code] };
          await this.pool.query("UPDATE agent_skill_trial SET status='failed',evidence=$2,updated_at=now() WHERE slug=$1", [trial.id, evidence]);
          return { state: "failed", summary: error.message, receipt: generalTextResult(evidence) };
        }
        return { state: "running", summary: "技能样例已进入独立会话" };
      }
      if (!["succeeded", "failed", "cancelled"].includes(child.status)) return { state: "running", summary: child.status === "interrupted" ? "试跑结果待核实，未重跑原样例" : "独立会话正在试跑技能" };
      const evidence = trial.evidence ?? await this.evidence(trial, child, snapshot);
      const status = evidence.checksPassed ? "succeeded" : "failed";
      await this.pool.query("UPDATE agent_skill_trial SET status=$2,evidence=$3,updated_at=now() WHERE slug=$1 AND evidence IS NULL", [trial.id, status, evidence]);
      const artifact = await this.workspace.artifacts.stageExternal(run, task.stepKey, trial.id, { kind: "report", title: "Skill样例试跑报告", filename: `${trial.id}.json`, mimeType: "application/json",
        bytes: Buffer.from(JSON.stringify(evidence, null, 2)), sourceRefs: trial.request.sample.resources, metadata: { trialId: trial.id, childSessionId: trial.child_session_id, childRunId: child.id, packageHash: trial.package_hash } });
      return { state: status, summary: evidence.checksPassed ? "技能样例断言通过，内容质量尚需验证" : "技能样例未通过，请查看实际执行证据", artifacts: [artifact], receipt: generalTextResult({ ...evidence, artifacts: [{ id: artifact.id, revision: artifact.revision, kind: artifact.kind, title: artifact.title }] }) };
    } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
  }

  private async evidence(trial: Trial, child: GeneralRun, snapshot: Awaited<ReturnType<GeneralWorkspaceService["store"]["readSnapshot"]>>) {
    const failures: string[] = []; if (child.status !== "succeeded") failures.push(`RUN_${child.status.toUpperCase()}`);
    if (snapshot.messages.length !== 1 || snapshot.messages[0]?.messageId !== trial.id) failures.push("TRIAL_INPUT_CHANGED");
    const messages = child.checkpoint.messages as { role: string; content: { type: string; text?: string }[] }[] | undefined;
    const final = messages?.filter(message => message.role === "assistant").at(-1)?.content.filter(part => part.type === "text").map(part => part.text ?? "").join("\n") ?? "";
    if (!final.trim()) failures.push("EMPTY_RESPONSE");
    const checks = trial.request.checks.responseIncludes.map(text => ({ kind: "responseIncludes", expected: text, passed: final.includes(text) }));
    if (checks.some(check => !check.passed)) failures.push("RESPONSE_CHECK_FAILED");
    const calls = (await this.pool.query("SELECT logical_step_key,tool,input,status,receipt FROM agent_tool_call WHERE run_id=$1 ORDER BY created_at,slug", [child.id])).rows;
    const executions = calls.filter(call => call.tool === "workspace_exec").map(call => ({ command: call.input.command, ...call.receipt?.details }));
    const candidate = await this.candidate({ ownerId: trial.owner_id, sessionId: trial.parent_session_id }, trial.request.packageRef);
    if (candidate.packageHash !== trial.package_hash) failures.push("SKILL_INTEGRITY");
    if (candidate.scripts.length && !executions.some(execution => execution.status === "succeeded" && execution.exitCode === 0)) failures.push("SCRIPT_NOT_EXECUTED");
    if (executions.some(execution => execution.status !== "succeeded" || execution.exitCode !== 0)) failures.push("SCRIPT_EXECUTION_FAILED");
    const scope = this.scope(trial); const workspaceId = this.workspace.workspaceId(scope);
    const row = (await this.pool.query("SELECT revision FROM agent_workspace WHERE slug=$1 AND owner_id=$2 AND session_id=$3", [workspaceId, scope.ownerId, scope.sessionId])).rows[0];
    const files = (await this.workspace.checkpoints.read(scope, workspaceId, row.revision)).files;
    if (candidate.files.some(file => files.find(item => item.path === file.path)?.sha256 !== hash(file.content))) failures.push("CANDIDATE_CHANGED");
    const fileChecks = trial.request.checks.files.map(check => { const file = files.find(file => file.path === check.path); return { ...check, passed: !!file && (check.includes === undefined || Buffer.from(file.data, "base64").toString("utf8").includes(check.includes)) }; });
    if (fileChecks.some(check => !check.passed)) failures.push("FILE_CHECK_FAILED");
    const outputArtifacts = [];
    for (const artifact of snapshot.artifacts) {
      const original = await this.workspace.artifacts.read(scope.ownerId, scope.sessionId, artifact.id, artifact.revision);
      outputArtifacts.push({ id: artifact.id, revision: artifact.revision, title: artifact.title, sha256: original.sha256 });
    }
    return { trialId: trial.id, status: failures.length ? "failed" : "succeeded", checksPassed: !failures.length, quality: "not_scored", failures,
      packageHash: trial.package_hash, packageRef: trial.request.packageRef, model: trial.request.model, sampleResources: trial.sample_resources,
      childSessionId: scope.sessionId, childRunId: child.id, inputHash: hash(JSON.stringify(trial.child_input)), transcriptHash: hash(JSON.stringify(child.checkpoint.messages ?? [])),
      response: final, checks, fileChecks, executions, outputArtifacts,
      toolTrace: calls.map(call => ({ stepKey: call.logical_step_key, tool: call.tool, status: call.status, inputHash: hash(JSON.stringify(call.input)), receiptHash: hash(JSON.stringify(call.receipt)) })) };
  }
}
