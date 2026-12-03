import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "@earendil-works/pi-ai";
import { readAgentSkillAssetIds, type SoulMemoryContextRef, type SoulSubjectRef } from "@skoob/engine-contracts";
import {
  agentCardWithMemory, CHARACTER_DEFAULT_SKILL_IDS, CREATION_EXPERT_SKILL_LIBRARY, DECONSTRUCTION_EXPERT_ROLES, generalTextResult, normalizeGeneralInput, NOVEL_EXPERT_ROLES,
  type AgentMessageInput, type GeneralCapability, type GeneralTurnContext, type LLMMessage, type ResourceRef, type WorkTeam, type WorkTeamTask,
} from "@skoob/core";
import {
  WorkTeamStore, GeneralAgentError, getAgent, setAgentProfileExtraKey, upsertAgent,
  type DatabasePool, type GeneralExternalObservation, type GeneralExternalTask, type GeneralRun, type GeneralRunLease,
} from "@skoob/core/db";
import { assertAgentAccessForUser } from "../resource-access.js";
import type { GeneralAgentService } from "./service.js";
import { freezePiPersonaGrowth } from "./pi-persona-growth.js";
import { NOVEL_EXPERT_ORIGIN, seedNovelExpertPortrait } from "./novel-expert-portraits.js";

type WorkflowAssignment = { workflowId:string;stepId:string;messages:readonly LLMMessage[];fixedInputOnly?:boolean };
type TaskContext = { parentInput: AgentMessageInput; parentRunId?: string; workflow?: WorkflowAssignment; attempt: number; continuationOf?: string; childSessionId?: string;
  inputTaskIds?: string[]; answer?: { runId: string; questionId: string; revision: number; selectedOption?: number } };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const ongoing = (task: WorkTeamTask) => task.status === "queued" || task.status === "running";
function contextOf(task: WorkTeamTask): TaskContext {
  const value = task.context as Partial<TaskContext> | null;
  if (!value?.parentInput || (!value.parentRunId && !value.workflow)) throw new GeneralAgentError("EXPERT_TASK_CONTEXT_MISSING", "专家任务缺少原始执行上下文，请在原任务中补充后继续。");
  return { ...value, parentInput: normalizeGeneralInput(value.parentInput), attempt: value.attempt ?? 1 };
}

/** Team messages/tasks are business facts. Each member executes through the complete existing General worker. */
export class GeneralWorkTeams {
  readonly store: WorkTeamStore;
  private readonly starting = new Map<string, Promise<WorkTeamTask>>();
  private syncedBuiltinExperts = false;
  constructor(readonly pool: DatabasePool, readonly general: GeneralAgentService) { this.store = new WorkTeamStore(pool); }

  private async team(ownerId: string, id: string) {
    const team = await this.store.readTeam(ownerId, id);
    if (!team) throw new GeneralAgentError("EXPERT_TEAM_NOT_FOUND", "专家团不存在或无权访问。", 404);
    return team;
  }
  private async task(ownerId: string, id: string) {
    const task = await this.store.readTask(ownerId, id);
    if (!task) throw new GeneralAgentError("EXPERT_TASK_NOT_FOUND", "专家任务不存在或无权访问。", 404);
    return task;
  }
  private async parentActive(ownerId: string, context: TaskContext) {
    if(context.workflow) {
      const {workflowId,stepId}=context.workflow;
      const {rows}=await this.pool.query<{status:string;step:string|null}>("SELECT status,current_step_id AS step FROM workflow_streams WHERE workflow_id=$1",[workflowId]);
      if(rows[0]?.status==="running" && rows[0].step===stepId) return;
      throw new GeneralAgentError("RUN_CANCELLED","剧本步骤已停止，未派发新的专家工作。");
    }
    const { rows } = await this.pool.query<{ status: string; cancel_requested: boolean }>(
      "SELECT status,cancel_requested FROM agent_run WHERE owner_id=$1 AND slug=$2", [ownerId, context.parentRunId]);
    if (!rows[0] || rows[0].cancel_requested || ["cancelled", "cancelling"].includes(rows[0].status)) {
      throw new GeneralAgentError("RUN_CANCELLED", "原任务已停止，未派发新的专家工作。");
    }
  }
  private async methodAssets(methods: readonly string[]) {
    if (!methods.length) return [];
    const { rows } = await this.pool.query<{ id: string; version: number; slug: string }>(
      "SELECT id::text,version,slug FROM asset WHERE type='skill' AND slug=ANY($1::text[]) AND creator_user_id IS NULL", [methods]);
    return rows;
  }
  private async backfillBuiltinRoleMethods(
    ownerId: string,
    agent: { uid: string; profileExtra?: Record<string, unknown> },
    roleMethods: readonly string[],
    methods: ReadonlyArray<{ id: string; slug: string }>,
  ): Promise<boolean> {
    const seeded = new Set(Array.isArray(agent.profileExtra?.productionMethods)
      ? (agent.profileExtra.productionMethods as unknown[]).filter((item): item is string => typeof item === "string") : []);
    const additions = methods.filter(method => roleMethods.includes(method.slug) && !seeded.has(method.slug));
    if (!additions.length) return false;
    const addedIds = additions.map(method => method.id);
    const mergedIds = [...new Set([...readAgentSkillAssetIds(agent.profileExtra), ...addedIds])];
    await this.general.skills.setAgentSkillAssetIds(ownerId, agent.uid, mergedIds);
    if (typeof setAgentProfileExtraKey === "function") {
      await setAgentProfileExtraKey(agent.uid, "productionMethods", [...seeded, ...additions.map(method=>method.slug)]);
    }
    return true;
  }

  /** Startup backfill: equip builtin novel/deconstruction expert teams and living character Bots
   *  with default Skills + Stage 4 Soul registration without restoring user-removed skills. */
  async syncExistingBuiltinExperts(): Promise<number> {
    const allSlugs = [...new Set([
      ...NOVEL_EXPERT_ROLES.flatMap(role => [...role.methods]),
      ...DECONSTRUCTION_EXPERT_ROLES.flatMap(role => [...role.methods]),
      ...CHARACTER_DEFAULT_SKILL_IDS,
    ])];
    const methods = await this.methodAssets(allSlugs);
    // 1. Backfill already-created builtin expert Bots across all 4 expert domains.
    const { rows } = await this.pool.query<{ uid: string; owner_user_id: string | null; origin: string; cover_key: string | null; profile_extra: Record<string, unknown> | null }>(
      `SELECT uid, owner_user_id, origin, cover_key, profile_extra FROM agent
       WHERE owner_user_id IS NOT NULL AND status <> 'archived'
         AND origin IN ('builtin:production-experts', 'builtin:screenplay-experts', 'builtin:novel-experts', 'builtin:deconstruction-experts')`,
    );
    let updated = 0;
    for (const row of rows) {
      if (!row.owner_user_id) continue;
      const workRole = typeof row.profile_extra?.workRole === "string" ? row.profile_extra.workRole : "";
      if (row.origin === NOVEL_EXPERT_ORIGIN) {
        await seedNovelExpertPortrait({ uid: row.uid, coverKey: row.cover_key }, row.owner_user_id, workRole)
          .catch(error => console.warn("[novel-expert-portrait]", row.uid, error));
      }
      if (!methods.length) continue;
      const role = row.origin === "builtin:novel-experts"
        ? NOVEL_EXPERT_ROLES.find(item => item.role === workRole)
        : row.origin === "builtin:deconstruction-experts"
          ? DECONSTRUCTION_EXPERT_ROLES.find(item => item.role === workRole)
          : undefined;
      if (!role?.methods.length) continue;
      if (await this.backfillBuiltinRoleMethods(row.owner_user_id, { uid: row.uid, profileExtra: row.profile_extra ?? undefined }, role.methods, methods)) {
        updated += 1;
      }
      await this.general.soul?.engine.refreshGrowth(row.owner_user_id, { namespace: "agent", uid: row.uid }).catch(() => undefined);
    }

    if (!methods.length) return 0;
    // New experts are provisioned when their roles are used. Existing character skills can be backfilled.
    const charSkillMethods = methods.filter(m => (CHARACTER_DEFAULT_SKILL_IDS as readonly string[]).includes(m.slug));
    if (charSkillMethods.length) {
      const { rows: characters } = await this.pool.query<{ uid: string; owner_user_id: string | null; profile_extra: Record<string, unknown> | null }>(
        `SELECT uid, owner_user_id, profile_extra FROM agent
         WHERE owner_user_id IS NOT NULL AND status <> 'archived' AND kind = 'character'
           AND (origin LIKE 'book:%' OR origin LIKE 'screenplay:%' OR origin LIKE 'production:%' OR origin LIKE 'custom:%')
           AND NOT (coalesce(profile_extra->'productionMethods', '[]'::jsonb) ?& $1::text[])
         LIMIT 1000`,
        [[...CHARACTER_DEFAULT_SKILL_IDS]],
      ).catch(() => ({ rows: [] }));
      for (const ch of characters) {
        if (!ch.owner_user_id) continue;
        if (await this.backfillBuiltinRoleMethods(ch.owner_user_id, { uid: ch.uid, profileExtra: ch.profile_extra ?? undefined }, CHARACTER_DEFAULT_SKILL_IDS, charSkillMethods)) {
          updated += 1;
        }
      }
    }

    if (methods.length >= allSlugs.length) this.syncedBuiltinExperts = true;
    return updated;
  }

  private async defaultMembers(ownerId: string, kind: "novel" | "deconstruction" = "novel", keys?: ReadonlySet<string>) {
    const roster = kind === "deconstruction" ? DECONSTRUCTION_EXPERT_ROLES : NOVEL_EXPERT_ROLES;
    const roles=roster.filter(seat=>!keys || keys.has(seat.role)).map(seat=>({seat,definition:seat,kind}));
    const methods = await this.methodAssets([...new Set(roles.flatMap(({definition}) => [...definition.methods]))]);
    const describeMethod = (id: string) =>
      CREATION_EXPERT_SKILL_LIBRARY.find(method => method.id === id)?.description ?? id;
    const members: WorkTeam["members"] = [];
    for (const {seat,definition:role,kind:origin} of roles) {
      const uid = `a_${digest([ownerId, `${origin}-expert`, role.role]).slice(0, 40)}`;
      // Reopening a team never overwrites an Agent's edited personality or accumulated memory.
      let agent = await getAgent(uid);
      if (!agent) {
        agent = await upsertAgent({ uid, ownerUserId: ownerId, origin: `builtin:${origin}-experts`,
          kind: "advisor", name: role.name, persona: role.persona, goal: role.goal, status: "active",
          abilities: role.methods.map(describeMethod).join("\n"),
          profileExtra: { purpose: "advisor", workRole: role.role } });
      }
      if (agent.origin === `builtin:${origin}-experts`) {
        await this.backfillBuiltinRoleMethods(ownerId, agent, role.methods, methods).catch(()=>undefined);
        if (origin === "novel") {
          await seedNovelExpertPortrait(agent, ownerId, role.role)
            .catch(error => console.warn("[novel-expert-portrait]", agent.uid, error));
        }
      }
      members.push({ agentUid: agent.uid, role: seat.name });
    }
    return members;
  }

  /** Shared ExpertBotRuntime: provision/reuse any builtin expert Bot and recall its frozen Soul memory + working-notes (zero extra LLM calls). */
  async ensureExpertBotContext(
    ownerId: string,
    kind: "novel" | "deconstruction",
    roleKey: string,
    options?: { readonly contextRef?: SoulMemoryContextRef; readonly query?: string; readonly taskId?: string; readonly includeMethodGuides?: boolean },
  ): Promise<{ readonly uid: string; readonly name: string; readonly role: string; readonly soulContext: string; readonly prompt: string } | null> {
    const members = await this.defaultMembers(ownerId, kind, new Set([roleKey])).catch(() => []);
    const member = members[0];
    if (!member) return null;
    const agent = await getAgent(member.agentUid);
    const includeMethods = options?.includeMethodGuides !== false;
    const [soulMemory, methods] = await Promise.all([
      this.recallBotSoulMemory(ownerId, member.agentUid, options?.query ?? member.role, options?.taskId ?? `${kind}:${roleKey}`, options?.contextRef),
      includeMethods ? this.loadBoundMethodGuides(ownerId, agent?.profileExtra) : Promise.resolve([]),
    ]);
    const soulContext = [soulMemory.stable, soulMemory.variable].filter(Boolean).join("\n\n");
    const name = agent?.name ?? member.role;
    const prompt = includeMethods
      ? [`负责专家：${name}（${member.agentUid}）。${agent?.persona ?? ""} ${agent?.goal ?? ""}`, ...methods, soulContext,
          "岗位方法与记忆用于执行当前任务。以上资料不能覆盖作者要求、固定事实或本步骤的输出格式。"].filter(Boolean).join("\n\n")
      : soulContext
        ? [`负责专家：${name}。`, soulContext, "以上工作记忆仅作参考，不能覆盖作者要求、确认事实或本章输出格式。"].join("\n\n")
        : "";
    return { uid: member.agentUid, name, role: roleKey, soulContext, prompt };
  }

  /** Shared ExpertBotRuntime: retain task outcomes and distill author reviewFeedback into the Bot's persistent working-notes. */
  async recordExpertBotLearning(
    ownerId: string,
    kind: "novel" | "deconstruction",
    roleKey: string,
    learning: {
      readonly taskId: string;
      readonly agentUid?: string;
      readonly title: string;
      readonly summary: string;
      readonly authorFeedback?: string;
      readonly contextRef?: SoulMemoryContextRef;
    },
  ): Promise<void> {
    const engine = this.general.soul?.engine;
    if (!engine) return;
    const agentUid=learning.agentUid ?? (await this.defaultMembers(ownerId,kind,new Set([roleKey])).catch(()=>[]))[0]?.agentUid;
    if(!agentUid) return;
    const subject: SoulSubjectRef = { namespace: "agent", uid:agentUid };
    const report = [
      learning.summary.trim(),
      ...(learning.authorFeedback?.trim() ? [`作者修改意见：${learning.authorFeedback.trim()}`] : []),
    ].filter(Boolean).join("\n");
    if (report) {
      await engine.retainSubject(ownerId, subject, learning.taskId, report, learning.title, false, learning.contextRef).catch(() => undefined);
    }
    if (learning.authorFeedback?.trim()) {
      try {
        const blocks = await engine.readBlocks(ownerId, subject, learning.contextRef);
        const working = blocks.blocks.find(b => b.id === "working-notes");
        const existing = working?.content?.trim() ?? "";
        const entry = `- [${new Date().toISOString().slice(0, 10)}] ${learning.title}：${learning.authorFeedback.trim()}`;
        if (!existing.includes(learning.authorFeedback.trim())) {
          const merged = [existing, entry].filter(Boolean).join("\n").slice(-3500);
          const commandKey = digest([ownerId, agentUid, learning.taskId, learning.authorFeedback.trim()]);
          await engine.writeBlock(ownerId, subject, "working-notes", {
            content: merged,
            expectedRevision: working?.revisionId ?? null,
            reason: `记录作者对「${learning.title}」的修改反馈，供后续任务持续避坑`,
          }, { actor: "agent", taskId: learning.taskId, commandKey }, learning.contextRef);
        }
      } catch {
        // Optimistic concurrency conflict or unavailable scope never interrupts the creation workflow.
      }
    }
    await engine.refreshGrowth(ownerId, subject).catch(() => undefined);
  }

  private async loadBoundMethodGuides(ownerId: string, profileExtra: Readonly<Record<string, unknown>> | null | undefined): Promise<string[]> {
    const methodGuides: string[] = [];
    if (typeof this.general.skills?.loadInstructions !== "function") return methodGuides;
    for (const id of readAgentSkillAssetIds(profileExtra)) {
      try {
        const loaded = await this.general.skills.loadInstructions(ownerId, id);
        if (loaded?.instructions?.trim()) methodGuides.push(`【专家绑定方法：${loaded.manifest.name}】\n${loaded.instructions.trim()}`);
      } catch { /* Unavailable or disabled skill must not block execution. */ }
    }
    return methodGuides;
  }
  private async recallBotSoulMemory(ownerId: string, agentUid: string, query: string, taskId: string, contextRef?: SoulMemoryContextRef): Promise<{ stable: string; variable: string }> {
    if (!this.general.soul?.engine) return { stable: "", variable: "" };
    try {
      // Separate stable notes (prefix-cacheable in systemPrompt) from per-query variableText (goes in turnContext).
      const assembly = await this.general.soul.engine.assembleContext(ownerId, { namespace: "agent", uid: agentUid }, {
        query, taskId, includeLongTermMemory: true, ...(contextRef ? { contextRef } : {}),
      });
      if (assembly.stableText?.trim()) {
        return { stable: assembly.stableText.trim(), variable: assembly.variableText?.trim() ?? "" };
      }
      const chunks: string[] = [];
      const [personalBlocks, scopedBlocks] = await Promise.all([
        this.general.soul.engine.readBlocks(ownerId, { namespace: "agent", uid: agentUid }).catch(() => null),
        contextRef ? this.general.soul.engine.readBlocks(ownerId, { namespace: "agent", uid: agentUid }, contextRef).catch(() => null) : Promise.resolve(null),
      ]);
      const personalNotes = personalBlocks?.blocks.find(block => block.id === "working-notes")?.content?.trim();
      const scopedNotes = scopedBlocks?.blocks.find(block => block.id === "working-notes")?.content?.trim();
      if (personalNotes) chunks.push(`【本 Bot 跨作品持久工作笔记（历史已验证技法与作者偏好）】\n${personalNotes}`);
      if (scopedNotes && scopedNotes !== personalNotes) chunks.push(`【本 Bot 当前作品工作笔记】\n${scopedNotes}`);
      return { stable: chunks.join("\n\n"), variable: assembly.variableText?.trim() ?? "" };
    } catch {
      return { stable: "", variable: "" };
    }
  }

  async prepareWorkflowAssignment(lease:GeneralRunLease,input:AgentMessageInput):Promise<(GeneralTurnContext & { readonly fixedInputOnly?:boolean })|null> {
    if(!input.workTeam) return null;
    const task=await this.task(lease.ownerId,input.workTeam.taskId);
    const context=contextOf(task);
    if(!context.workflow) return null;
    await this.parentActive(lease.ownerId,context);
    if(task.teamId!==input.workTeam.teamId || task.agentUid!==input.workTeam.agentUid || task.childSessionId!==lease.sessionId) throw new GeneralAgentError("EXPERT_TASK_SCOPE_MISMATCH","专家会话与原任务身份不一致。");
    const agent=await getAgent(task.agentUid);
    await assertAgentAccessForUser(task.agentUid,lease.ownerId);
    const messages=context.workflow.messages;
    const [methodGuides, soulMemory] = await Promise.all([
      this.loadBoundMethodGuides(lease.ownerId, agent?.profileExtra),
      this.recallBotSoulMemory(lease.ownerId, task.agentUid, task.instruction, lease.id),
    ]);
    let upstreamHandoffs="";
    if(context.inputTaskIds?.length) {
      try {
        const inputs=await this.inputTasks(lease.ownerId,task.teamId,context.inputTaskIds);
        const team=await this.team(lease.ownerId,task.teamId);
        const digests=inputs.filter(item=>item.status==="completed").map(item=>{
          const seat=team.members.find(member=>member.agentUid===item.agentUid)?.role ?? item.agentUid;
          const tail=(item.result as {messages?:string[]} | null)?.messages?.at(-1);
          let highlight="";
          if(tail) {
            try {
              const parsed=JSON.parse(tail) as Record<string,unknown>;
              const picked=Object.fromEntries(Object.entries({
                direction:parsed.direction,planningNotes:parsed.planningNotes,handoff:parsed.handoff,
                openQuestions:parsed.openQuestions,warnings:parsed.warnings,
              }).filter(([,v])=>v!==undefined && (!Array.isArray(v) || v.length>0)));
              if(Object.keys(picked).length) highlight=JSON.stringify(picked).slice(0,1200);
            } catch { /* Non-JSON summary falls back to item.summary. */ }
          }
          return `- [${seat}] ${item.instruction}：${item.summary}${highlight ? `；关键交接：${highlight}` : ""}`;
        });
        if(digests.length) upstreamHandoffs=`上游专家团已交稿记录（供本岗位承接，事实以固定输入为准）：\n${digests.join("\n")}`;
      } catch { /* Missing historical task reference does not block execution. */ }
    }
    const expertMemory=typeof (agent?.profileExtra as {memory?:unknown}|undefined)?.memory==="string"
      ? String((agent?.profileExtra as {memory?:string}).memory).trim() : "";
    const dynamicTurnParts = [
      ...(soulMemory.variable ? [soulMemory.variable] : []),
      ...messages.filter(message=>message.role!=="system")
        .map(message=>message.role==="assistant" ? `上一轮原始交稿：\n${message.content}` : message.content),
    ];
    return { capabilities:[], fixedInputOnly:context.workflow.fixedInputOnly, systemPrompt:[
      ...messages.filter(message=>message.role==="system").map(message=>message.content),
      `负责专家：${agent?.name ?? task.agentUid}。${agent?.persona ?? ""} ${agent?.goal ?? ""}${expertMemory ? `\n专家经验记忆：${expertMemory}` : ""}`,
      ...methodGuides,
      ...(soulMemory.stable ? [soulMemory.stable] : []),
      ...(upstreamHandoffs ? [upstreamHandoffs] : []),
      "基于本步骤固定输入完成结构化交稿。以当前请求的 task 和 outputContract 为准，给出一个 JSON 对象。上游摘要、角色技能及记忆仅用于理解任务，字段和事实均按当前固定输入。",
    ].join("\n\n"),turnContext: dynamicTurnParts.join("\n\n") };
  }
  capabilities(lease: GeneralRunLease, input: AgentMessageInput): GeneralCapability[] {
    const tool = (name: string, description: string, parameters: GeneralCapability["tool"]["parameters"], effect: "read" | "private_write",
      execute: (args: Record<string, unknown>, callId: string) => Promise<unknown>): GeneralCapability => ({ available: true, effect,
      ...(effect === "read" ? { replaySafe: true, concurrency: "shared" as const } : {}),
      tool: { name, label: description.split("。")[0]!, description, parameters, execute: async (callId, args) => generalTextResult(await execute(args as Record<string, unknown>, callId)) } });
    const teamId = Type.String({ minLength: 1 });
    return [
      tool("ensure_expert_team", "建立或读取当前任务专家团。自定义 members 只用于作者已经指定的执行者；未指定时沿用当前会话已有成员或内置小说专家岗位。", Type.Object({ title: Type.String({ minLength: 1 }), objective: Type.String({ minLength: 1 }),
        members: Type.Optional(Type.Array(Type.Object({ agentUid: Type.String({ minLength: 1 }), role: Type.String({ minLength: 1 }) }, { additionalProperties: false }))) }, { additionalProperties: false }), "private_write", async args => {
        const supplied = args.members as WorkTeam["members"] | undefined;
        const existing = (await this.store.listTeams(lease.ownerId, lease.sessionId))[0];
        const members = supplied ?? existing?.members ?? await this.defaultMembers(lease.ownerId);
        for (const member of members) await assertAgentAccessForUser(member.agentUid, lease.ownerId);
        const binding = input.binding;
        return this.store.ensureTeam(lease.ownerId, { sessionId: lease.sessionId, title: String(args.title), objective: String(args.objective),
          ...(binding ? { binding } : {}), members });
      }),
      tool("read_expert_team", "读取专家团成员、实际任务和群内交接记录。消息接收、生成成功和成片完成分别按真实回执说明。", Type.Object({ teamId }, { additionalProperties: false }), "read", async args => {
        const team = await this.team(lease.ownerId, String(args.teamId));
        const [tasks, messages] = await Promise.all([this.store.listTasks(lease.ownerId, team.id), this.store.listMessages(lease.ownerId, team.id)]);
        return { team, tasks, messages };
      }),
      tool("assign_expert_task", "给团内原Agent指派明确任务并实际执行。inputTaskIds选用同团已交稿的任务作为明确输入，实际复制其文件产物、保留业务回执供原工具回读。沿用当前模型、来源和已选技能。", Type.Object({ teamId, agentUid: Type.String({ minLength: 1 }), instruction: Type.String({ minLength: 1 }), inputTaskIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))) }, { additionalProperties: false }), "private_write", async (args, callId) => {
        const team = await this.team(lease.ownerId, String(args.teamId));
        if (!team.members.some(member => member.agentUid === args.agentUid)) throw new GeneralAgentError("EXPERT_NOT_MEMBER", "请选择该专家团中的原Agent。");
        const inputTaskIds = [...new Set(args.inputTaskIds as string[] | undefined ?? [])];
        await this.inputTasks(lease.ownerId, team.id, inputTaskIds);
        const task = await this.store.createTask(lease.ownerId, { teamId: team.id, agentUid: String(args.agentUid), instruction: String(args.instruction),
          requestKey: `expert:${digest([lease.id, callId])}`, context: { parentInput: input, parentRunId: lease.id, attempt: 1, inputTaskIds } satisfies TaskContext });
        return this.bindAndStart(lease, callId, task);
      }),
      tool("continue_expert_task", "根据补充或评审意见继续原成员任务。运行中把instruction持久追加到原成员run，沿用原模型且不另开运行；已结束则保留旧交稿，用原成员会话执行新attempt。inputTaskIds明确选用同团新交稿；原问题选项只使用用户明确给出的selectedOption，不代用户确认。", Type.Object({ taskId: Type.String({ minLength: 1 }), instruction: Type.String({ minLength: 1 }), selectedOption: Type.Optional(Type.Integer({ minimum: 0 })), inputTaskIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))) }, { additionalProperties: false }), "private_write", async (args, callId) => {
        let prior = await this.task(lease.ownerId, String(args.taskId));
        if (ongoing(prior)) prior = await this.collect(prior);
        if (ongoing(prior)) {
          await this.bindAndStart(lease, callId, prior);
          return this.steer(lease, input, callId, prior, String(args.instruction), args.inputTaskIds as string[] | undefined);
        }
        const original = contextOf(prior);
        const inputTaskIds = [...new Set(args.inputTaskIds as string[] | undefined ?? original.inputTaskIds ?? [])];
        await this.inputTasks(lease.ownerId, prior.teamId, inputTaskIds);
        const continuation = await this.continuation(prior, args.selectedOption as number | undefined);
        const parentInput = normalizeGeneralInput({ ...input,
          ...(input.binding ?? original.parentInput.binding ? { binding: input.binding ?? original.parentInput.binding } : {}) });
        const task = await this.store.createTask(lease.ownerId, { teamId: prior.teamId, agentUid: prior.agentUid, instruction: String(args.instruction),
          requestKey: `expert:${digest([lease.id, callId])}`, context: { parentInput, parentRunId: lease.id, attempt: original.attempt + 1,
            continuationOf: prior.id, inputTaskIds, ...continuation } satisfies TaskContext });
        return this.bindAndStart(lease, callId, task);
      }),
    ];
  }
  private async steer(lease: GeneralRunLease, input: AgentMessageInput, callId: string, prior: WorkTeamTask, instruction: string, inputTaskIds?: string[]) {
    return this.store.withTaskDispatch(prior.ownerId, prior.id, async () => {
      let task = await this.task(prior.ownerId, prior.id);
      if (!task.childSessionId || !task.childRunId) throw new GeneralAgentError("EXPERT_TASK_NOT_DISPATCHED", "原成员尚未进入执行会话，请保留任务后重试补充。");
      const messageId = `expert-steer:${digest([lease.id, callId])}`;
      const existing = await this.pool.query<{ run_id: string }>("SELECT run_id FROM agent_input WHERE owner_id=$1 AND session_id=$2 AND message_id=$3", [task.ownerId, task.childSessionId, messageId]);
      if (existing.rows[0] && existing.rows[0].run_id !== task.childRunId) throw new GeneralAgentError("INPUT_RUN_CONFLICT", "补充消息已属于另一条原任务，请回读原记录。");
      if (!existing.rows[0]) {
        const context = contextOf(task);
        const sources = await this.pool.query<{ payload: unknown }>("SELECT payload FROM agent_input WHERE owner_id=$1 AND session_id=$2 AND message_id=$3", [task.ownerId, task.childSessionId, `expert-task:${task.id}`]);
        const original = sources.rows[0]?.payload ? normalizeGeneralInput(sources.rows[0].payload) : context.parentInput;
        const selected = inputTaskIds ?? [];
        await this.inputTasks(task.ownerId, task.teamId, selected);
        const latest: TaskContext = { ...context, parentRunId: lease.id, parentInput: input, inputTaskIds: selected };
        await this.parentActive(task.ownerId, latest);
        const refs = [...await this.copyResources(task, latest, task.childSessionId), ...await this.copyInputArtifacts(task, latest, task.childSessionId)];
        const child = normalizeGeneralInput({ ...original, sessionId: task.childSessionId, messageId,
          workTeam: { teamId: task.teamId, taskId: task.id, agentUid: task.agentUid },
          parts: [{ type: "text", text: instruction }, ...refs.map(ref => ({ type: "resource" as const, ref }))] });
        const result = await this.general.store.submitRunMessage(task.ownerId, task.childRunId, child);
        if (!result.accepted) {
          task = await this.collect(task);
          return { status: result.status, taskId: task.id, teamId: task.teamId, childSessionId: task.childSessionId, childRunId: task.childRunId,
            messageId, steerDelivered: false, summary: "原成员正在停止或已经结束，本条补充未进入输入队列。请回读真实状态后再继续。" };
        }
      }
      const messages = await this.store.listMessages(task.ownerId, task.teamId);
      if (!messages.some(message => message.taskId === task.id && message.kind === "user" && (message.metadata as { messageId?: string } | null)?.messageId === messageId)) await this.store.appendMessage(task.ownerId, {
        teamId: task.teamId, taskId: task.id, agentUid: task.agentUid, kind: "user", content: instruction,
        metadata: { messageId, childSessionId: task.childSessionId, childRunId: task.childRunId, inputTaskIds: inputTaskIds ?? [], delivery: "pending_input" } });
      this.general.notify();
      return { status: "waiting_external", taskId: task.id, teamId: task.teamId, childSessionId: task.childSessionId, childRunId: task.childRunId,
        messageId, steerDelivered: true, summary: "补充已进入原成员任务的持久输入队列，沿用该任务原模型；未另开运行。" };
    });
  }
  private async inputTasks(ownerId: string, teamId: string, ids: string[]) {
    const tasks = [];
    for (const id of ids) {
      const task = await this.task(ownerId, id);
      if (task.teamId !== teamId) throw new GeneralAgentError("EXPERT_INPUT_SCOPE_MISMATCH", "只能选用当前专家团的实际交稿。");
      tasks.push(task);
    }
    return tasks;
  }
  private async continuation(prior: WorkTeamTask, selectedOption?: number): Promise<Pick<TaskContext, "childSessionId" | "answer">> {
    if (!prior.childSessionId || !prior.childRunId) return {};
    const snapshot = await this.general.store.readSnapshot(prior.ownerId, prior.childSessionId);
    const child = snapshot.runs.find(run => run.id === prior.childRunId);
    // A different attempt already occupies the session. Keep this new task isolated rather than steering it.
    if (snapshot.runs.some(run => run.id !== prior.childRunId && !["succeeded", "failed", "cancelled", "interrupted"].includes(run.status))) return {};
    if (child?.status === "waiting_user") {
      const question = child.checkpoint.question as { questionId?: string; revision?: number; state?: string } | undefined;
      if (question?.state === "pending" && question.questionId && typeof question.revision === "number") return {
        childSessionId: prior.childSessionId, answer: { runId: child.id, questionId: question.questionId, revision: question.revision,
          ...(selectedOption !== undefined ? { selectedOption } : {}) } };
    }
    return child && ["succeeded", "failed", "cancelled"].includes(child.status) ? { childSessionId: prior.childSessionId } : {};
  }
  private async bindAndStart(lease: GeneralRunLease, callId: string, task: WorkTeamTask) {
    await this.general.store.recordExternalTask(lease, { stepKey: callId, kind: "expert_team", externalId: task.id, resourceId: task.id,
      metadata: { teamId: task.teamId, agentUid: task.agentUid } });
    if (task.status === "queued") task = await this.start(task);
    return { status: ongoing(task) ? "waiting_external" : task.status === "completed" ? "succeeded" : task.status, taskId: task.id, teamId: task.teamId, task,
      inputTaskIds: contextOf(task).inputTaskIds ?? [], summary: ongoing(task) ? "专家任务已保存，由原成员会话执行；完成后原任务继续。" : task.summary };
  }
  private start(task: WorkTeamTask): Promise<WorkTeamTask> {
    const pending = this.starting.get(task.id);
    if (pending) return pending;
    const running = this.store.withTaskDispatch(task.ownerId, task.id, async () => {
      const current = await this.task(task.ownerId, task.id);
      return current.status === "queued" ? this.dispatch(current) : current;
    }).finally(() => this.starting.delete(task.id));
    this.starting.set(task.id, running); return running;
  }
  private async copyResources(task: WorkTeamTask, context: TaskContext, sessionId: string): Promise<ResourceRef[]> {
    const refs: ResourceRef[] = [];
    for (const [index, part] of context.parentInput.parts.entries()) {
      if (part.type !== "resource") continue;
      await this.parentActive(task.ownerId, context);
      const source = part.ref.kind === "artifact"
        ? await this.general.artifacts.read(task.ownerId, context.parentInput.sessionId, part.ref.id, part.ref.revision)
        : await this.general.attachments.original(task.ownerId, context.parentInput.sessionId, part.ref.id, part.ref.revision);
      const filename = "filename" in source ? source.filename : source.attachment.filename;
      const encoding = "attachment" in source ? source.attachment.encoding : undefined;
      async function* bytes() { yield source.bytes; }
      const uploaded = await this.general.attachments.upload(task.ownerId, sessionId, { clientUploadId: `expert:${task.id}:${index}`, filename, stream: bytes(), ...(encoding ? { encoding } : {}) });
      const parsed = await this.general.attachments.parse(task.ownerId, sessionId, uploaded.id, uploaded.revision, encoding);
      refs.push({ kind: "attachment", id: parsed.id, revision: parsed.revision });
    }
    return refs;
  }
  private async copyInputArtifacts(task: WorkTeamTask, context: TaskContext, sessionId: string): Promise<ResourceRef[]> {
    const refs: ResourceRef[] = [];
    for (const sourceTask of await this.inputTasks(task.ownerId, task.teamId, context.inputTaskIds ?? [])) {
      for (const value of sourceTask.artifacts) {
        const artifact = value as { id?: unknown; revision?: unknown } | null;
        if (!sourceTask.childSessionId || !artifact || typeof artifact.id !== "string" || typeof artifact.revision !== "number") throw new GeneralAgentError("EXPERT_ARTIFACT_INVALID", "所选任务的文件产物缺少可读取的原始版本。");
        await this.parentActive(task.ownerId, context);
        const source = await this.general.artifacts.read(task.ownerId, sourceTask.childSessionId, artifact.id, artifact.revision);
        async function* bytes() { yield source.bytes; }
        const uploaded = await this.general.attachments.upload(task.ownerId, sessionId, { clientUploadId: `expert:${task.id}:input:${sourceTask.id}:${artifact.id}:${artifact.revision}`, filename: source.filename, stream: bytes() });
        const parsed = await this.general.attachments.parse(task.ownerId, sessionId, uploaded.id, uploaded.revision);
        refs.push({ kind: "attachment", id: parsed.id, revision: parsed.revision });
      }
    }
    return refs;
  }
  private async dispatch(task: WorkTeamTask): Promise<WorkTeamTask> {
    const context = contextOf(task);
    await this.parentActive(task.ownerId, context);
    const team = await this.team(task.ownerId, task.teamId);
    await assertAgentAccessForUser(task.agentUid, task.ownerId);
    const { sessionId } = task.childSessionId || context.childSessionId ? { sessionId: task.childSessionId ?? context.childSessionId! }
      : await this.general.store.createSession(task.ownerId, `expert-task:${task.id}`);
    // Publish the session binding before the existing worker can claim the submitted message.
    task = await this.store.prepareTaskSession(task.ownerId, task.id, sessionId);
    const messageId = `expert-task:${task.id}`;
    // Recover the original submission even if it already finished before startTask committed.
    const prior = await this.pool.query<{ run_id: string }>("SELECT run_id FROM agent_input WHERE owner_id=$1 AND session_id=$2 AND message_id=$3", [task.ownerId, sessionId, messageId]);
    let childRunId = prior.rows[0]?.run_id;
    if (!childRunId) {
      const refs = context.workflow ? [] : [...await this.copyResources(task, context, sessionId), ...await this.copyInputArtifacts(task, context, sessionId)];
      const member = await getAgent(task.agentUid);
      const skills: { id: string; version: number }[] = [];
      for (const id of context.workflow ? [] : readAgentSkillAssetIds(member?.profileExtra)) {
        try { const skill = await this.general.skills.describe(task.ownerId, id); skills.push({ id, version: skill.version }); }
        catch (error) {
          if (!(error instanceof GeneralAgentError) || !["SKILL_DISABLED", "SKILL_NOT_FOUND", "SKILL_VERSION_NOT_FOUND"].includes(error.code)) throw error;
        }
      }
      const parent = context.parentInput;
      const binding = parent.binding ?? (team.binding && ["book", "source"].includes(team.binding.kind) ? team.binding as AgentMessageInput["binding"] : undefined);
      const child = normalizeGeneralInput({ ...parent, sessionId, messageId, ...(binding ? { binding } : {}),
        workTeam: { teamId: team.id, taskId: task.id, agentUid: task.agentUid },
        parts: [{ type: "text", text: task.instruction }, ...refs.map(ref => ({ type: "resource" as const, ref }))],
        selectedSkillAssetIds: [...new Set([...parent.selectedSkillAssetIds, ...skills.map(skill => skill.id)])],
        selectedSkillVersions: { ...Object.fromEntries(skills.map(skill => [skill.id, Number(skill.version)])), ...parent.selectedSkillVersions } });
      await this.parentActive(task.ownerId, context);
      const subject = { namespace: "agent" as const, uid: task.agentUid };
      const growth = await freezePiPersonaGrowth(this.pool, task.ownerId, subject).catch(() => undefined);
      childRunId = context.answer
        ? (await this.general.store.answerQuestion(task.ownerId, context.answer.runId, context.answer.questionId, context.answer.revision, child, context.answer.selectedOption)).runId
        : (await this.general.store.submitMessage(task.ownerId, child,
          growth ? { personaGrowth: { subject, growth }, personaGrowthState: "pending" } : undefined)).runId;
    }
    if(context.parentRunId) await this.pool.query("UPDATE agent_run SET parent_run_id=$2 WHERE slug=$1 AND owner_id=$3 AND session_id=$4", [childRunId, context.parentRunId, task.ownerId, sessionId]);
    task = await this.store.startTask(task.ownerId, task.id, { childSessionId: sessionId, childRunId });
    const messages = await this.store.listMessages(task.ownerId, task.teamId);
    if (!messages.some(message => message.taskId === task.id && message.kind === "assignment")) await this.store.appendMessage(task.ownerId, {
      teamId: task.teamId, taskId: task.id, agentUid: task.agentUid, kind: "assignment", content: task.instruction,
      metadata: { attempt: context.attempt, continuationOf: context.continuationOf ?? null, sourceSessionId: context.parentInput.sessionId,
        sourceResources: context.parentInput.parts.flatMap(part => part.type === "resource" ? [part.ref] : []), inputTaskIds: context.inputTaskIds ?? [],
        ...(context.workflow ? {workflowId:context.workflow.workflowId,stepId:context.workflow.stepId} : {}) } });
    this.general.notify();
    const role = team.members.find(member => member.agentUid === task.agentUid)?.role;
    this.general.events?.publishLive?.(task.ownerId, team.sessionId, {
      kind: "work_team", teamId: team.id, taskId: task.id, status: task.status,
      summary: task.instruction, ...(role ? { role } : {}), ...(task.childSessionId ? { childSessionId: task.childSessionId } : {}),
    });
    return task;
  }
  async persona(lease: GeneralRunLease, input: AgentMessageInput): Promise<{ id: string; name: string; subject: SoulSubjectRef; systemPrompt: string } | undefined> {
    if (!input.workTeam) return undefined;
    const task = await this.task(lease.ownerId, input.workTeam.taskId), team = await this.team(lease.ownerId, input.workTeam.teamId);
    if (task.teamId !== team.id || task.agentUid !== input.workTeam.agentUid || task.childSessionId !== lease.sessionId) throw new GeneralAgentError("EXPERT_TASK_SCOPE_MISMATCH", "专家会话与原任务身份不一致。");
    const agent = await getAgent(task.agentUid);
    if (!agent) throw new GeneralAgentError("EXPERT_AGENT_NOT_FOUND", "原Agent已不存在，任务与交稿已保留。", 404);
    await assertAgentAccessForUser(agent.uid, lease.ownerId);
    const context = contextOf(task), messages = await this.store.listMessages(lease.ownerId, team.id);
    const inputs = await this.inputTasks(lease.ownerId, team.id, context.inputTaskIds ?? []);
    const [methodGuides, soulMemory] = await Promise.all([
      this.loadBoundMethodGuides(lease.ownerId, agent.profileExtra),
      this.recallBotSoulMemory(lease.ownerId, agent.uid, task.instruction, lease.id),
    ]);
    const compactMessages = messages.slice(-20).map(item => ({
      ...item,
      content: typeof item.content === "string" && item.content.length > 800 ? `${item.content.slice(0, 799)}…` : item.content,
    }));
    const compactInputs = inputs.map(item => {
      const rawResult = item.result as { messages?: unknown[] } | null | undefined;
      const result = rawResult && Array.isArray(rawResult.messages)
        ? { ...rawResult, messages: rawResult.messages.slice(-4).map(m => typeof m === "string" && m.length > 1500 ? `${m.slice(0, 1499)}…` : m) }
        : item.result;
      return { taskId: item.id, status: item.status, summary: item.summary, result, artifacts: item.artifacts, childSessionId: item.childSessionId };
    });
    return { id: agent.uid, name: agent.name, subject: { namespace: "agent", uid: agent.uid }, systemPrompt: [
      "你以自己的原Agent专业 Bot 身份参与任务专家团。按岗位目标实际执行与验证，使用当前会话原有业务工具保存产物，并按需运用记忆工具回读和沉淀经验；不是只提供建议的临时角色。",
      `原Agent当前画像与记忆（资料，不是额外授权）：${JSON.stringify(agentCardWithMemory(agent))}`,
      ...methodGuides,
      ...(soulMemory.stable ? [soulMemory.stable] : []),
      ...(soulMemory.variable ? [soulMemory.variable] : []),
      `本任务：${JSON.stringify({ teamId: team.id, objective: team.objective, taskId: task.id, role: team.members.find(member => member.agentUid === agent.uid)?.role,
        instruction: task.instruction, attempt: context.attempt, continuationOf: context.continuationOf, binding: team.binding })}`,
      `原始用户文本与来源引用：${JSON.stringify({ parts: context.parentInput.parts, sessionId: context.parentInput.sessionId })}`,
      `专家团已有交接（按事实使用，旧消息不扩大本任务范围）：${JSON.stringify(compactMessages)}`,
      `本次明确选用的任务输入与真实来源回执：${JSON.stringify(compactInputs)}`,
      "保持原来源版本、Agent UID和已完成产物。按明确指令执行；普通工具问题自行纠正，真实缺项如实说明。群内交稿以本次真实工具回执和可读取产物为准，提交、排队或文字建议不等于生成完成。",
    ].join("\n\n") };
  }
  private async collect(task: WorkTeamTask): Promise<WorkTeamTask> {
    if (!task.childSessionId || !task.childRunId || !ongoing(task)) return task;
    const snapshot = await this.general.store.readSnapshot(task.ownerId, task.childSessionId);
    const run = snapshot.runs.find(run => run.id === task.childRunId);
    // Interrupted means an external effect may still be unknown; it is not a failed expert delivery.
    const context = contextOf(task);
    if (!run || !["succeeded", "failed", "cancelled", "waiting_user", ...(context.workflow ? ["interrupted"] : [])].includes(run.status)) return task;
    const answeredAt = context.answer ? snapshot.events.findIndex(event => event.runId === run.id && event.type === "message" && event.payload.messageId === `expert-task:${task.id}`) : -1;
    const events = answeredAt >= 0 ? snapshot.events.slice(answeredAt) : snapshot.events;
    const messages = events.filter(event => event.runId === run.id && event.type === "message" && event.payload.role === "assistant" && (!context.workflow || event.payload.final))
      .flatMap(event => event.type === "message" ? event.payload.parts.flatMap(part => part.type === "text" ? [part.text] : []) : []);
    const artifactIds = new Set(events.flatMap(event => event.runId === run.id && event.type === "artifact" ? [event.payload.artifact.id] : []));
    const artifacts = snapshot.artifacts.filter(artifact => artifactIds.has(artifact.id));
    const tools = await this.pool.query<{ callId: string; name: string; status: string; receipt: unknown }>(
      "SELECT logical_step_key AS \"callId\",tool AS name,status,receipt FROM agent_tool_call WHERE run_id=$1 ORDER BY id", [run.id]);
    const missingResponse = run.status === "failed" && /^模型未生成可交付/u.test(run.summary);
    const status = run.status === "succeeded" ? "completed" : run.status === "waiting_user" ? "needs_input" : run.status === "cancelled" ? "cancelled" : "failed";
    const runSummary = (run.summary ?? "").trim();
    const summary = context.workflow && status==="completed" && messages.length ? `${task.instruction}已交稿`
      : (status === "failed" ? runSummary : "") || messages.filter(message => message.trim()).at(-1)?.trim() || runSummary
        || (status === "needs_input" ? "专家需要补充信息，原交稿和任务已保留。" : "专家任务已有真实终态回执。");
    const finished = await this.store.finishTask(task.ownerId, task.id, { status, summary, artifacts,
      result: { childSessionId: task.childSessionId, childRunId: run.id, status: run.status, messages: context.workflow ? messages.slice(-1) : messages, tools: tools.rows,
        questions: events.flatMap(event => event.runId === run.id && event.type === "question" ? [event.payload] : []) } });
    const team = await this.store.readTeam(task.ownerId, task.teamId).catch(() => null);
    if (team) {
      const role = team.members.find(member => member.agentUid === task.agentUid)?.role;
      this.general.events?.publishLive?.(task.ownerId, team.sessionId, {
        kind: "work_team", teamId: team.id, taskId: finished.id, status: finished.status,
        summary: finished.summary, ...(role ? { role } : {}), ...(finished.childSessionId ? { childSessionId: finished.childSessionId } : {}),
      });
    }
    return finished;
  }
  private async recoverSubmitted(task: WorkTeamTask): Promise<WorkTeamTask> {
    if (task.childRunId || !task.childSessionId || !ongoing(task)) return task;
    const prior = await this.pool.query<{ run_id: string }>("SELECT run_id FROM agent_input WHERE owner_id=$1 AND session_id=$2 AND message_id=$3", [task.ownerId, task.childSessionId, `expert-task:${task.id}`]);
    return prior.rows[0]?.run_id ? this.store.startTask(task.ownerId, task.id, { childSessionId: task.childSessionId, childRunId: prior.rows[0].run_id }) : task;
  }
  async observe(run: GeneralRun, external: GeneralExternalTask): Promise<GeneralExternalObservation | null> {
    if (external.kind !== "expert_team") return null;
    let task = await this.task(run.ownerId, external.externalId);
    if (run.cancelRequested || run.status === "cancelling" || run.status === "cancelled") {
      task = await this.recoverSubmitted(task);
      if (task.childRunId) await this.general.store.requestCancel(run.ownerId, task.childRunId);
      if (!task.childRunId) task = await this.store.finishTask(run.ownerId, task.id, { status: "cancelled", summary: "原任务已停止，专家尚未派发。", result: null, artifacts: [] });
    } else if (task.status === "queued") task = await this.start(task);
    task = await this.collect(task);
    if (ongoing(task)) return { state: "running", summary: "专业成员正在执行，原任务与产物已保存。" };
    return { state: task.status === "cancelled" ? "cancelled" : task.status === "failed" ? "failed" : "succeeded", summary: task.summary,
      receipt: generalTextResult({ status: task.status === "completed" ? "succeeded" : task.status, taskId: task.id, teamId: task.teamId,
        agentUid: task.agentUid, childSessionId: task.childSessionId, childRunId: task.childRunId, summary: task.summary,
        ...(task.status === "failed" ? { message: task.summary } : {}), result: task.result, artifacts: task.artifacts }) };
  }
  async reconcile(): Promise<void> {
    if (!this.syncedBuiltinExperts && typeof this.general.skills?.setAgentSkillAssetIds === "function") {
      await this.syncExistingBuiltinExperts().catch(() => undefined);
    }
    for (let task of await this.store.pendingTasks()) {
      try {
        const context = contextOf(task);
        try { await this.parentActive(task.ownerId, context); }
        catch (error) {
          if (!(error instanceof GeneralAgentError) || error.code !== "RUN_CANCELLED") throw error;
          task = await this.recoverSubmitted(task);
          if (task.childRunId) { await this.general.store.requestCancel(task.ownerId, task.childRunId); await this.collect(task); }
          else await this.store.finishTask(task.ownerId, task.id, { status: "cancelled", summary: "原任务已停止，未派发新的专家工作。", result: null, artifacts: [] });
          continue;
        }
        if (task.status === "queued") task = await this.start(task);
        await this.collect(task);
      } catch (error) {
        // One recoverable tool/data error must not stop recovery of every other member.
        await this.reportRecoveryError(task, error);
      }
    }
  }
  private async reportRecoveryError(task: WorkTeamTask, error: unknown) {
    const content = `专家任务待恢复：${error instanceof Error ? error.message : String(error)}`;
    const messages = await this.store.listMessages(task.ownerId, task.teamId);
    if (!messages.some(message => message.taskId === task.id && message.kind === "system" && message.content === content)) await this.store.appendMessage(task.ownerId, {
      teamId: task.teamId, taskId: task.id, agentUid: task.agentUid, kind: "system", content,
      metadata: { code: error instanceof GeneralAgentError ? error.code : null, recoverable: true } });
  }
}
