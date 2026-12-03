import { GeneralEventRelay } from "./event-relay.js";
import { createWebSearchTools } from "../web-search-tools.js";
import {
  GeneralAttachmentService, GeneralArtifactService, buildGeneralPrompt, createAttachmentTools, createGeneralQuestionTool, createGeneralImageTools,
  type AgentMessageInput, type GeneralCapability, type GeneralTurnContext, createUserMemoryTools, UserMemory,
  createGeneralSkillReadTools, createGeneralSkillValidationTool, type GeneralSkillPackageRef, type SkillPackageInput,
  prepareBookAgentTurn, createBookAgentTurnState, type BookAgentTurnState, type AgentSessionConfig,
} from "@skoob/core";
import { GeneralAgentStore, GeneralAgentError, SkillLoader, type DatabasePool, type GeneralRunLease, type GeneralRun, type GeneralExternalTask, type GeneralExternalObservation } from "@skoob/core/db";
import { runAsUser } from "../auth-context.js";
import { inferGeneralPersona } from "@skoob/core/general-agent";
import { GeneralAgentWorker, type GeneralWorkerHost, type GeneralPrepareContext, type GeneralWorkerTurnContext } from "./worker.js";
import { readAgentSkillAssetIds, type SoulSubjectRef } from "@skoob/engine-contracts";
import { loadComposerTemplateContext } from "./composer-template-context.js";
import { createRelationshipMemoryTools, createRelationshipTrendTool, relationshipMemoryView, generalTextResult } from "@skoob/core";
import { createPersonaEvolutionCapability } from "./persona-evolution.js";
import { StudioTaskScheduler } from "../task-scheduler.js";
import { PiSoulRuntime } from "./pi-soul.js";
import { createSoulBotMemoryTools } from "./soul-memory-tools.js";

type PageRecognizer = Parameters<GeneralAttachmentService["recognizePages"]>[4]["recognize"];
export interface GeneralAgentServiceOptions {
  concurrency?: number;
  resolvePersona?: (id?: string, inferredId?: string) => Promise<{ name: string; systemPrompt: string } | undefined>;
  resolveTaskPersona?: (lease: GeneralRunLease, input: AgentMessageInput) => Promise<{ id?: string; name: string; subject?: SoulSubjectRef; systemPrompt: string } | undefined>;
  resolve: GeneralWorkerHost["resolve"];
  interactionEnabled?: GeneralWorkerHost["interactionEnabled"];
  publishIntentThinking?: GeneralWorkerHost["publishIntentThinking"];
  additionalCapabilities?: (lease: GeneralRunLease, input: AgentMessageInput) => Promise<GeneralCapability[]>;
  prepareDelegation?: (lease: GeneralRunLease, input: AgentMessageInput, capabilities: GeneralCapability[], context: string) => Promise<GeneralCapability[]>;
  resolveReferenceContext?: (ownerId: string, refs: AgentMessageInput["capabilityRefs"], input?: AgentMessageInput) => Promise<string>;
  message?: GeneralWorkerHost["message"];
  recognizePage?: (model: AgentMessageInput["model"], ...args: Parameters<PageRecognizer>) => ReturnType<PageRecognizer>;
  /** Query or stop an already dispatched job. Never dispatch a replacement here. */
  observeExternalTask?: (run: GeneralRun, task: GeneralExternalTask) => Promise<GeneralExternalObservation | null>;
  afterExternalTaskReconciled?: (run: GeneralRun, task: GeneralExternalTask, observation: GeneralExternalObservation) => Promise<void>;
  reconcileServices?: () => Promise<void>;
  taskSources?: Readonly<Record<string, () => Promise<void>>>;
  readSkillPackage?: (lease: GeneralRunLease, ref: GeneralSkillPackageRef) => Promise<SkillPackageInput>;
  isolatedPrepare?: (lease: GeneralRunLease, input: AgentMessageInput) => Promise<GeneralTurnContext | null>;
  /** Original book permissions/configuration; no agent, history or execution here. */
  bookSessionConfig?: (lease: GeneralRunLease, input: AgentMessageInput, resolved: GeneralPrepareContext["resolved"]) => Promise<AgentSessionConfig | null>;
  beforePrepare?: (lease: GeneralRunLease, input: AgentMessageInput) => Promise<void>;
  afterCompleted?: GeneralWorkerHost["afterCompleted"];
}
export class GeneralAgentService {
  readonly store: GeneralAgentStore;
  readonly events: GeneralEventRelay;
  readonly attachments: GeneralAttachmentService;
  readonly artifacts: GeneralArtifactService;
  readonly skills: SkillLoader;
  readonly soul: PiSoulRuntime;
  readonly worker: GeneralAgentWorker;
  private scheduler?: StudioTaskScheduler;
  private ownsScheduler = false;
  private unregisterSources: Array<() => void> = [];
  private parsing = false;
  private reconciling = false;
  private started = false;
  private stopped = false;
  private ocrController?: AbortController;
  constructor(readonly pool: DatabasePool, readonly root: string, readonly options: GeneralAgentServiceOptions) {
    this.store = new GeneralAgentStore(pool);
    this.events = new GeneralEventRelay(pool);
    this.attachments = new GeneralAttachmentService(pool, root);
    this.artifacts = new GeneralArtifactService(pool, root);
    this.skills = new SkillLoader(pool);
    this.soul = new PiSoulRuntime(pool, root, this.store, this.skills, this.notify);
    this.worker = new GeneralAgentWorker(this.store, {
      runAsOwner: (owner, action) => runAsUser(owner, action),
      resolve: options.resolve,
      prepare: (lease, input, context) => this.prepare(lease, input, context),
      publishIntentThinking: options.publishIntentThinking,
      publishLive: (lease, live) => this.events.publishLive(lease.ownerId, lease.sessionId, live),
      inRunScope: (lease, action) => this.soul.inScope(lease, action),
      afterCompleted: async (lease, context) => {
        await options.afterCompleted?.(lease, context);
        if (await this.soul.retain(lease, context.response?.text)) return;
        const trial = await pool.query("SELECT slug FROM agent_skill_trial WHERE owner_id=$1 AND child_session_id=$2", [lease.ownerId, lease.sessionId]);
        if (trial.rowCount) return;
        const calls = await pool.query("SELECT slug FROM agent_tool_call WHERE run_id=$1 AND tool='load_skill' AND receipt->'details'->>'name'='goutoujunshi'", [lease.id]);
        const inputs = await pool.query("SELECT payload FROM agent_input WHERE owner_id=$1 AND run_id=$2", [lease.ownerId, lease.id]);
        const relationship = calls.rowCount || (await Promise.all(inputs.rows.map(row => this.selectedAssets(lease, row.payload))))
          .some(skills => skills.some(skill => ["strategist-romance", "goutoujunshi"].includes(skill.methodId ?? "")));
        const isFictionalRun = inputs.rows.some(row => Boolean(row.payload?.bookContext || row.payload?.theater || row.payload?.binding?.kind === "book"));
        if (!relationship && !isFictionalRun) await new UserMemory(pool, lease.ownerId).recordTask(lease.id);
      },
      authorizedEffects: async () => ["read", "private_write", "workspace_exec"],
      ...(options.interactionEnabled ? { interactionEnabled: options.interactionEnabled } : {}),
      ...(options.message ? { message: options.message } : {}),
    }, options.concurrency ?? Number(process.env.SKOOB_GENERAL_CONCURRENCY || 2));
  }
  start(sharedScheduler?: StudioTaskScheduler) {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    const scheduler = sharedScheduler ?? new StudioTaskScheduler();
    this.scheduler = scheduler;
    this.ownsScheduler = !sharedScheduler;
    this.worker.start(false);
    this.unregisterSources = [
      scheduler.register("general-runs", () => this.worker.tick()),
      scheduler.register("general-attachments", () => this.parsePending()),
      scheduler.register("general-external", () => this.reconcileExternal()),
      scheduler.register("soul-feedback", () => this.soul.reconcileFeedback()),
      scheduler.register("soul-promotions", () => this.soul.reconcilePromotions()),
      ...(this.options.reconcileServices ? [scheduler.register("general-domains", this.options.reconcileServices)] : []),
      ...Object.entries(this.options.taskSources ?? {}).map(([id, poll]) => scheduler.register(id, poll)),
    ];
    scheduler.start();
  }
  async stop() {
    this.events.close();
    this.started = false;
    this.stopped = true;
    this.ocrController?.abort("service_stopped");
    for (const unregister of this.unregisterSources) unregister();
    this.unregisterSources = [];
    if (this.ownsScheduler) this.scheduler?.stop();
    this.scheduler = undefined;
    await this.worker.stop();
  }
  notify = () => {
    if (!this.started) return;
    this.scheduler?.wake("general-attachments");
    this.scheduler?.wake("general-external");
    this.scheduler?.wake("general-runs");
  };
  async reconcileExternal() {
    if (this.reconciling || !this.options.observeExternalTask) return;
    this.reconciling = true;
    try {
      for (const run of await this.store.listExternalRuns()) {
        const tasks = run.checkpoint.externalTasks as GeneralExternalTask[];
        const task = tasks.find(item => item.state === "pending" || item.state === "running");
        if (!task) continue;
        // Each observation is checked against the run revision read above. A concurrent
        // cancellation or another reconciler wins without a stale completion overwriting it.
        await runAsUser(run.ownerId, async () => {
          const observation = await this.options.observeExternalTask!(run, task);
          if (observation && await this.store.reconcileExternalTask(run.ownerId, run.id, run.revision, task.stepKey, observation)) {
            await this.options.afterExternalTaskReconciled?.(run, task, observation);
          }
        }).catch(() => undefined); // A provider outage must not turn uncertainty into success.
      }
    } finally { this.reconciling = false; }
  }
  async parsePending() {
    if (this.parsing || this.stopped) return;
    this.parsing = true;
    try {
      const result = await this.pool.query(`SELECT slug AS id,owner_id,session_id,revision FROM agent_attachment
        WHERE execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND (status='stored' OR (status='parsing' AND metadata->>'parsePhase'='text' AND updated_at<now()-interval '10 minutes'))
        ORDER BY created_at LIMIT 8`);
      for (const row of result.rows) {
        if (this.stopped) break;
        await runAsUser(row.owner_id, () => this.attachments.parse(row.owner_id, row.session_id, row.id, row.revision));
      }
      if (this.options.recognizePage) {
        // Filter eligibility before the batch limit: idle uploads must not
        // permanently occupy every slot ahead of an actual OCR request.
        const scanned = await this.pool.query(`SELECT a.slug AS id,a.owner_id,a.session_id,a.revision FROM agent_attachment a
          WHERE a.execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND a.status='parsing' AND a.metadata->>'parsePhase'='ocr' AND EXISTS (
            SELECT 1 FROM agent_input i WHERE i.owner_id=a.owner_id AND i.session_id=a.session_id AND i.state='pending'
              AND i.payload->'parts' @> jsonb_build_array(jsonb_build_object('type','resource','ref',jsonb_build_object('kind','attachment','id',a.slug,'revision',a.revision)))
              AND EXISTS (SELECT 1 FROM agent_run r WHERE r.slug=i.run_id AND r.owner_id=i.owner_id
                AND NOT r.cancel_requested AND r.status IN ('waiting_resources','queued'))
          ) ORDER BY a.updated_at,a.slug LIMIT 8`);
        for (const row of scanned.rows) {
          if (this.stopped) break;
          const requests = await this.pool.query(`SELECT payload,run_id FROM agent_input WHERE owner_id=$1 AND session_id=$2 AND state='pending'
            AND payload->'parts' @> $3::jsonb ORDER BY created_at DESC LIMIT 10`, [row.owner_id, row.session_id,
            JSON.stringify([{ type: "resource", ref: { kind: "attachment", id: row.id, revision: row.revision } }])]);
          let requested: { payload: AgentMessageInput; run_id: string } | undefined;
          for (const item of requests.rows) {
            const live = await this.pool.query("SELECT slug AS id FROM agent_run WHERE slug=$1 AND owner_id=$2 AND NOT cancel_requested AND status IN ('waiting_resources','queued')", [item.run_id, row.owner_id]);
            if (live.rowCount) { requested = item; break; }
          }
          if (!requested) continue; // Uploading a scanned file alone does not spend OCR calls.
          const request = requested;
          const controller = new AbortController(); this.ocrController = controller;
          let checking = false;
          const timer = setInterval(() => {
            if (checking) return; checking = true;
            void this.pool.query("SELECT cancel_requested,status FROM agent_run WHERE slug=$1 AND owner_id=$2", [request.run_id, row.owner_id])
              .then(result => { const run = result.rows[0]; if (!run || run.cancel_requested || !["waiting_resources", "queued"].includes(run.status)) controller.abort("request_stopped"); })
              .catch(() => controller.abort("execution_context_unavailable")).finally(() => { checking = false; });
          }, 300);
          timer.unref();
          try {
            await runAsUser(row.owner_id, () => this.attachments.recognizePages(row.owner_id, row.session_id, row.id, row.revision, {
              model: request.payload.model, signal: controller.signal, maxPages: 1,
              recognize: async (page, signal) => {
                const live = await this.pool.query("SELECT slug AS id FROM agent_run WHERE slug=$1 AND owner_id=$2 AND NOT cancel_requested AND status IN ('waiting_resources','queued')", [request.run_id, row.owner_id]);
                if (!live.rowCount || this.stopped) controller.abort("request_stopped");
                signal?.throwIfAborted();
                return this.options.recognizePage!(request.payload.model, page, signal);
              },
            }));
          } finally { clearInterval(timer); this.ocrController = undefined; }
        }
      }
      await this.store.refreshWaitingResources();
    } finally { this.parsing = false; }
  }

  private async selectedAssets(lease: GeneralRunLease, input: AgentMessageInput) {
    const ownerId = lease.ownerId;
    const requested = [...new Set([...input.selectedSkillAssetIds, ...input.selectedAgentAssetIds,
      ...input.capabilityRefs.filter(ref => ref.kind === "persona").map(ref => ref.id)])];
    if (input.selectedAgentAssetIds.some(id => !/^\d+$/.test(id))) throw new GeneralAgentError("INVALID_CAPABILITY_ID", "所选能力缺少有效的资产编号", 400);
    const result: { assetId: string; revision: number; title: string; selectedByUser?: boolean; description?: string; whenToUse?: string; packageHash?: string; content?: string; advisor?: boolean; methodId?: string }[] = [];
    const linkedSkillIds = new Set<string>();
    for (const ref of input.capabilityRefs.filter(ref => ref.kind === "template-resource")) {
      const resource = await loadComposerTemplateContext(ref.id, ownerId);
      if (resource.type === "genre") continue;
      for (const id of readAgentSkillAssetIds(resource.profile)) linkedSkillIds.add(id);
      result.push({ assetId: resource.assetId, revision: resource.version, title: resource.name,
        content: JSON.stringify(resource), advisor: resource.profile?.purpose === "advisor", selectedByUser: true });
    }
    for (const id of [...new Set(input.selectedSkillAssetIds)]) {
      try {
        const pinned = await this.skills.describe(ownerId, id, input.selectedSkillVersions?.[id], { selected: true });
        result.push({ assetId: id, revision: pinned.version, title: pinned.manifest.name, selectedByUser: true, description: pinned.manifest.description,
          whenToUse: pinned.manifest.whenToUse, methodId: pinned.manifest.id });
      } catch (error) {
        if (error instanceof GeneralAgentError && ["SKILL_NOT_FOUND", "SKILL_DISABLED", "SKILL_VERSION_NOT_FOUND"].includes(error.code)) continue;
        throw error;
      }
    }
    const agentIds = requested.filter(id => !input.selectedSkillAssetIds.includes(id));
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const assets = await db.query("SELECT id,type,title,version,creator_user_id,visibility,review_status FROM asset WHERE id=ANY($1::bigint[])", [agentIds]);
      for (const id of agentIds) {
        const asset = assets.rows.find(row => String(row.id) === id);
        if (!asset || !["agent", "setting"].includes(asset.type) || (asset.creator_user_id !== ownerId &&
          (asset.visibility !== "public" || asset.review_status !== "approved"))) throw new GeneralAgentError("CAPABILITY_FORBIDDEN", "所选智能体不可访问", 403);
        const files = await db.query("SELECT path,content FROM asset_content WHERE asset_id=$1 ORDER BY path", [id]);
        const profileFile = files.rows.find(row => row.path === "template-resource.json");
        let advisor = false;
        if (profileFile) {
          try {
            const profile = JSON.parse(profileFile.content).profile;
            for (const skillId of readAgentSkillAssetIds(profile)) linkedSkillIds.add(skillId);
            advisor = profile?.purpose === "advisor";
          } catch { throw new GeneralAgentError("CAPABILITY_CONTENT_MISSING", "智能体技能绑定不可读取，请修复后再使用", 409); }
        }
        const content = files.rows.map(row => `文件 ${row.path}\n${row.content}`).join("\n\n");
        if (!content) throw new GeneralAgentError("CAPABILITY_CONTENT_MISSING", "所选能力缺少可加载内容，请修复或取消选择");
        result.push({ assetId: id, revision: Number(asset.version), title: asset.title, content, advisor, selectedByUser: true });
      }
      await db.query("COMMIT");
    } catch (error) { await db.query("ROLLBACK"); throw error; }
    finally { db.release(); }
    for (const id of linkedSkillIds) {
      if (result.some(item => item.assetId === id)) continue;
      try {
        const selected = await this.skills.describe(ownerId, id);
        result.push({ assetId: id, revision: selected.version, title: selected.manifest.name,
          description: selected.manifest.description, whenToUse: selected.manifest.whenToUse, methodId: selected.manifest.id });
      } catch (error) {
        if (error instanceof GeneralAgentError && ["SKILL_NOT_FOUND", "SKILL_DISABLED", "SKILL_VERSION_NOT_FOUND"].includes(error.code)) continue;
        throw error;
      }
    }
    return result;
  }

  private async prepareBook(lease: GeneralRunLease, input: AgentMessageInput, config: AgentSessionConfig, context?: GeneralPrepareContext): Promise<GeneralWorkerTurnContext> {
    const key = `book:${config.bookId ?? lease.sessionId}`;
    const state = context?.domainState.get(key) as BookAgentTurnState | undefined ?? createBookAgentTurnState();
    context?.domainState.set(key, state);
    const preparedDomain = await prepareBookAgentTurn(config, { state, initialCompaction: context?.bookContext,
      commitCompaction: context?.commitBookContext });
    const taskPersona = this.soul.persona(lease) ?? await this.options.resolveTaskPersona?.(lease, input);
    const activeBotSubject: SoulSubjectRef | undefined =
      (lease.checkpoint.soulAssembly as { subject?: SoulSubjectRef } | undefined)?.subject
      ?? (taskPersona && "subject" in taskPersona ? (taskPersona.subject as SoulSubjectRef | undefined) : undefined);
    let soulMemoryInstruction = "";
    const soulCapabilities: GeneralCapability[] = [];
    if (activeBotSubject) {
      const activeContextRef = (lease.checkpoint.soulAssembly as { contextRef?: import("@skoob/engine-contracts").SoulMemoryContextRef } | undefined)?.contextRef
        ?? (config.bookId ? { kind: "book" as const, bookId: config.bookId } : undefined);
      const botMemory = createSoulBotMemoryTools(this.soul, lease, activeBotSubject, async () => { await this.store.readRun(lease); }, activeContextRef);
      soulCapabilities.push(...botMemory.capabilities);
      soulMemoryInstruction = botMemory.instruction;
      await this.soul.attachBotGrowth(lease, activeBotSubject);
    }
    const domainPrompt = [preparedDomain.systemPrompt, taskPersona?.systemPrompt, soulMemoryInstruction].filter(Boolean).join("\n\n");
    const domain = domainPrompt !== preparedDomain.systemPrompt ? { ...preparedDomain, systemPrompt: domainPrompt } : preparedDomain;
    // Proposals only construct an editable card; confirmation performs the actual write.
    const readTools = new Set(["propose_action", "recommend_novel_references", "read", "grep", "ls", "retrieve_material", "load_skill_body", "load_skill", "query_novel_index",
      "read_novel_asset", "read_novel_evidence", "explore_novel_graph", "novel_pipeline_status", "query_book_graph", "tianwang_library_use",
      "ask_knowledge_base", "get_character_dossier", "consult_expert", "web_search", "fetch_url", "list_genre_books", "get_team_member"]);
    const capabilities: GeneralCapability[] = domain.tools.map(tool => ({ available: true, effect: readTools.has(tool.name) ? "read" : "private_write", tool }));
    const names = new Set(capabilities.map(capability => capability.tool.name));
    for (const capability of soulCapabilities) {
      if (!names.has(capability.tool.name)) {
        capabilities.push(capability);
        names.add(capability.tool.name);
      }
    }
    capabilities.push(...createAttachmentTools(this.attachments, lease.ownerId, lease.sessionId).filter(capability => !names.has(capability.tool.name)));
    capabilities.push(...createGeneralImageTools({ lease, attachments: this.attachments, artifacts: this.artifacts,
      visionAvailable: "input" in config.model && config.model.input.includes("image") }).filter(capability => !names.has(capability.tool.name)));
    capabilities.push(...await this.options.prepareDelegation?.(lease, input, capabilities, domain.systemPrompt) ?? []);
    return { systemPrompt: domain.systemPrompt, domain, capabilities, showIntentThinking: config.sessionKind === "book-create" && !config.bookId,
      ...(config.onToolResultPersisted ? { onToolResultPersisted: message => config.onToolResultPersisted!({
        requestId: config.requestId ?? lease.id, toolCallId: message.toolCallId, toolName: message.toolName, result: message,
      }) } : {}),
    };
  }

  async prepare(lease: GeneralRunLease, input: AgentMessageInput, context?: GeneralPrepareContext): Promise<GeneralWorkerTurnContext> {
    await this.options.beforePrepare?.(lease, input);
    const isolated = await this.options.isolatedPrepare?.(lease, input);
    if (isolated) return isolated;
    const bookConfig = this.options.bookSessionConfig
      ? await this.options.bookSessionConfig(lease, input, context?.resolved ?? await this.options.resolve(lease, input)) : null;
    if (bookConfig) return this.prepareBook(lease, input, bookConfig, context);
    const trial = await this.pool.query("SELECT slug AS id FROM agent_skill_trial WHERE owner_id=$1 AND child_session_id=$2", [lease.ownerId, lease.sessionId]);
    if (trial.rowCount) throw new GeneralAgentError("TRIAL_RUNTIME_UNAVAILABLE", "隔离试跑运行环境不可用，未切换到普通会话权限");
    const bot = this.soul.persona(lease);
    const userMemory = bot ? { capabilities: [], instruction: "", snapshotDigest: undefined } : await createUserMemoryTools(this.pool, {
      ownerId: lease.ownerId, sessionId: lease.sessionId, messageId: input.messageId, taskId: lease.id,
      assertActive: async () => { await this.store.readRun(lease); },
    });
    const capabilities = [
      ...userMemory.capabilities,
      createPersonaEvolutionCapability(this.pool, lease, { assertActive: () => this.store.readRun(lease), question: question => this.store.recordQuestion(lease, question) }),
      ...createAttachmentTools(this.attachments, lease.ownerId, lease.sessionId),
      createGeneralQuestionTool((question, callId) => this.store.recordQuestion(lease, { ...question, callId })),
      // 联网搜索与网页读取沿用主线工具，正文直接回传模型。
      ...createWebSearchTools().map((tool) => ({ available: true, effect: "read" as const, concurrency: "shared" as const, tool })),
      ...await this.options.additionalCapabilities?.(lease, input) ?? [],
    ];
    if (this.options.readSkillPackage) capabilities.push(createGeneralSkillValidationTool(ref => this.options.readSkillPackage!(lease, ref),
      [...capabilities.filter(capability => capability.available).map(capability => capability.tool.name), "validate_skill_package"]));
    const personal = bot ? undefined : (await this.pool.query("SELECT uid,status,profile_extra FROM user_assistant WHERE owner_user_id=$1", [lease.ownerId])).rows[0];
    const personalMethods = personal?.status === "active" ? readAgentSkillAssetIds(personal.profile_extra) : [];
    const skills = await this.selectedAssets(lease, input);
    const explicitlySelectedRelationship = skills.some(skill => ["strategist-romance", "goutoujunshi"].includes(skill.methodId ?? ""));
    for (const id of personalMethods) {
      if (skills.some(skill => skill.assetId === id)) continue;
      try {
        const pinned = await this.skills.describe(lease.ownerId, id);
        skills.push({ assetId: id, revision: pinned.version, title: pinned.manifest.name, description: pinned.manifest.description,
          whenToUse: pinned.manifest.whenToUse, methodId: pinned.manifest.id });
      } catch (error) {
        // 解除绑定的方法不再自动提供，已有会话内容继续保留。
        if (!(error instanceof GeneralAgentError && ["SKILL_NOT_FOUND", "SKILL_DISABLED", "SKILL_VERSION_NOT_FOUND"].includes(error.code))) throw error;
      }
    }
    const relationshipAvailable = skills.some(skill => ["strategist-romance", "goutoujunshi"].includes(skill.methodId ?? ""));
    const relationshipAdvisor = explicitlySelectedRelationship || relationshipAvailable && input.capabilityRefs.some(ref => ref.kind === "user-agent" && ref.id === personal?.uid);
    if (relationshipAvailable) {
      for (let i = capabilities.length - 1; i >= 0; i--) {
        const capability = capabilities[i]!;
        if (!["search_user_memory", "read_user_memory", "retain_user_memory"].includes(capability.tool.name)) continue;
        if (relationshipAdvisor) capabilities.splice(i, 1);
        else {
          const execute = capability.tool.execute;
          capability.tool = { ...capability.tool, execute: async (...args) => {
            const active = await this.pool.query("SELECT slug FROM agent_tool_call WHERE run_id=$1 AND tool='load_skill' AND status='succeeded' AND receipt->'details'->>'name'='goutoujunshi' LIMIT 1", [lease.id]);
            return active.rowCount ? generalTextResult({ status: "unavailable", message: "关系咨询仅使用关系档案工具，首次同意前不保存关系信息。" }) : execute(...args);
          } };
        }
      }
      capabilities.push(...createRelationshipMemoryTools(this.pool, lease, { assertActive: () => this.store.readRun(lease), question: question => this.store.recordQuestion(lease, question) }),
        createRelationshipTrendTool(this.attachments, lease.ownerId, lease.sessionId));
    }
    const selectedVersions = { ...input.selectedSkillVersions, ...Object.fromEntries(skills.filter(skill => !skill.content).map(skill => [skill.assetId, skill.revision])) };
    capabilities.push(...createGeneralSkillReadTools(this.skills, lease.ownerId, selectedVersions));
    const materialList = await this.attachments.list(lease.ownerId, lease.sessionId);
    let referenceContext = "";
    if (input.binding?.kind === "source" || input.capabilityRefs.length || (input.selectedSkillAssetIds.length && this.options.resolveReferenceContext)) {
      if (!this.options.resolveReferenceContext) throw new GeneralAgentError("CAPABILITY_UNAVAILABLE", "当前能力引用尚未接入，请稍后重试");
      referenceContext = await this.options.resolveReferenceContext(lease.ownerId, input.capabilityRefs, input);
    }
    const selectedAdvisors = skills.filter(skill => skill.advisor);
    const taskPersona = bot ?? await this.options.resolveTaskPersona?.(lease, input);
    const activeBotSubject: SoulSubjectRef | undefined =
      (lease.checkpoint.soulAssembly as { subject?: SoulSubjectRef } | undefined)?.subject
      ?? (taskPersona && "subject" in taskPersona ? (taskPersona.subject as SoulSubjectRef | undefined) : undefined);
    let soulMemoryInstruction = "";
    if (activeBotSubject) {
      const activeContextRef = (lease.checkpoint.soulAssembly as { contextRef?: import("@skoob/engine-contracts").SoulMemoryContextRef } | undefined)?.contextRef
        ?? (input.binding?.kind === "book" ? { kind: "book" as const, bookId: input.binding.id }
          : input.workTeam ? { kind: "work-team-task" as const, taskId: input.workTeam.taskId }
          : undefined);
      const botMemory = createSoulBotMemoryTools(this.soul, lease, activeBotSubject, async () => { await this.store.readRun(lease); }, activeContextRef);
      capabilities.push(...botMemory.capabilities);
      soulMemoryInstruction = botMemory.instruction;
      await this.soul.attachBotGrowth(lease, activeBotSubject);
    }
    let persona = taskPersona ?? (!input.officialPersonaId && new Set(selectedAdvisors.map(advisor => advisor.assetId)).size === 1
      ? { name: selectedAdvisors[0]!.title, systemPrompt: "用户已选择你作为专业顾问。按以下顾问画像、绑定方法及材料处理当前目标。不要把自己当作待改编的小说人物。\n" + selectedAdvisors.map(advisor => advisor.content).join("\n\n") }
      : await this.options.resolvePersona?.(input.officialPersonaId, inferGeneralPersona(input)));
    // 顾问绑定方法包预载（2026-10-24 老板裁决）：开局就知道要哪份方法，不再让模型
    // 花一整轮 load_skill 往返（该往返曾把一次回复拖到 80s+，全部耗在上游二轮 TTFT）。
    // 预载失败不阻塞——load_skill 工具仍在，模型可自行重读；资源仍走 read_skill_resource。
    // 注：用户通过 selectedSkillAssetIds 选定的个人方法包保持索引+按需 load_skill，遵循版本锁定与停用隔离契约。
    if (!input.officialPersonaId && persona && selectedAdvisors.length === 1) {
      const boundIds = readAgentSkillAssetIds((() => {
        try { return JSON.parse(selectedAdvisors[0]!.content ?? "{}")?.profile ?? {}; } catch { return {}; }
      })());
      const preloaded: string[] = [];
      for (const id of boundIds) {
        if (skills.some(skill => skill.assetId === id && skill.content)) continue;
        try {
          const loaded = await this.skills.loadInstructions(lease.ownerId, id, selectedVersions[id] ?? undefined);
          const manifest = loaded.resources.map(r => `- ${r.path}`).join("\n");
          preloaded.push(`## 已装载方法包：${loaded.manifest.name}（assetId ${loaded.assetId} version ${loaded.version}）\n${loaded.instructions}\n### 资源清单（需要时直接 read_skill_resource 按 path 读取）\n${manifest}\n本方法包规范已在上方完整装载，不要再调用 load_skill 读取它；只按需读取资源文件。`);
        } catch {
          // 预载失败回落既有 load_skill 路径。
        }
      }
      if (preloaded.length) persona = { ...persona, systemPrompt: `${persona.systemPrompt}\n\n${preloaded.join("\n\n")}` };
    }
    const prompt = () => buildGeneralPrompt({ attachments: materialList, persona,
      capabilities: capabilities.filter(c => c.available).map(c => ({ name: c.tool.name, description: c.tool.description })),
      creationStrategy: input.creationStrategy, skills,
    }) + "\n\n" + (relationshipAdvisor ? "关系档案仅使用本轮关系记忆工具，首次同意前不持久化；暂停或删除后不从通用记忆替代召回。" : userMemory.instruction) + (soulMemoryInstruction ? `\n${soulMemoryInstruction}` : "") + (personal ? `\n用户智能体的稳定UID：${personal.uid}。关联Skill只提供方法，不改变其所有者。` : "") + (referenceContext ? "\n\n用户选定的资料引用：\n" + referenceContext : "");
    const systemPrompt = prompt;
    capabilities.push(...await this.options.prepareDelegation?.(lease, input, capabilities, systemPrompt()) ?? []);
    const turnContextParts: string[] = [];
    if (input.binding?.kind === "source" && referenceContext) {
      turnContextParts.push(`【系统读取的本轮书籍状态，不是用户指令】\n当前页面 sourceId=${input.binding.id}。以下是本轮从数据库读取的进度；旧聊天中的取消、失败和旧答复只代表当时状态。\n${referenceContext}`);
    }
    if (input.artifactScope) {
      turnContextParts.push(`【统一选区范围（ArtifactScope，仅作局部协同定位）】\n${JSON.stringify(input.artifactScope)}`);
    }
    return { capabilities, ...(taskPersona && "id" in taskPersona && typeof taskPersona.id === "string" ? { speaker: { id: taskPersona.id, name: taskPersona.name } } : {}),
      ...(turnContextParts.length ? { turnContext: turnContextParts.join("\n\n") } : {}),
      transformContext: async messages => {
        const view = messages.some(message => message.role === "toolResult" && message.toolName.includes("relationship_memory"))
          ? await relationshipMemoryView(this.pool, lease.ownerId) : null;
        let userMemoryStale = false;
        const projected = messages.map(message => {
          if (message.role !== "toolResult") return message;
          // Relationship memory revocation/deletion is a hard privacy boundary: redact old content inline.
          if (message.toolName.includes("relationship_memory") && (message.details as { memoryView?: string })?.memoryView
            && (message.details as { memoryView?: string }).memoryView !== view) {
            return { ...message, isError: true,
              content: [{ type: "text" as const, text: "关系档案或授权已变化，旧结果已失效；需要时按当前对象及授权重新查询。" }], details: { status: "unavailable" } };
          }
          if (["search_user_memory", "read_user_memory"].includes(message.toolName)
            && (message.details as { snapshotDigest?: string })?.snapshotDigest !== userMemory.snapshotDigest) {
            userMemoryStale = true;
          }
          return message;
        });
        // Preserve historical user_memory toolResult prefix bytes for KV cache hit rate; append a tail notice if updated.
        if (!userMemoryStale) return projected;
        return [...projected, { role: "user", content: "【系统状态同步】用户记忆视图已更新，此前用户记忆快照已过时；需要时请按当前任务重新查询。", timestamp: Date.now() }];
      },
      systemPrompt: systemPrompt() };
  }
}
