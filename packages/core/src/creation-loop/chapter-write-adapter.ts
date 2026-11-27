/**
 * 正文 executor，快速模式与会员仿真模式共用。
 *
 * 消费已确认「卷与循环」的 active_chapter 完整章纲 + 必要上下文切片,
 * 按「小说正文-Skill」直接写正文。**不经过旧 planner(章节 memo 规划)**
 * 与旧 writer 提示词链——章纲已在 chapter_plan 步骤确认,这里只渲染正文。
 *
 * 正文与本章变化同次返回，保存与投影由程序执行。simulate 可另有作者选择的仿真。
 */
import type { CreationProgressEvent } from "../agents/base.js";
import type { ReviewEvidenceExecution, ReviewEvidenceRef, ReviewEvidenceReport } from "../agents/review-evidence.js";
import type { CreationLoopStepExecution, CreationLoopStepHandlers } from "./service.js";
import type { WorkflowUsage } from "../workflow/contracts.js";
import { getSimulationHooks } from "./simulation-hooks-registry.js";
import { simulationFallback } from "./simulation-hooks.js";
import { renderTianyanContext, readTianyanTrajectoryInput } from "./tianyan-input.js";
import { getAgentSync } from "./agent-sync-registry.js";
import { loadChapterDraft, saveChapterDraftSimulation } from "../db/chapter-draft-store.js";
import { observeExecutionSpan } from '../utils/execution-span.js';
import { getBookPersistence } from "../state/book-persistence.js";
import { withLlmCallScope } from "../llm/call-log.js";
import { mergeWorkflowUsage } from "../workflow/usage.js";
import { normalizeAgentRecord, type AgentSyncExecution, type SyncResult } from "../agents/agent-sync.js";
import { countChapterLength } from "../utils/length-metrics.js";
import type { CreationGraphProjectionInput } from "./foundation-adapter.js";

export interface ChapterWritePort {
  writeChapter(request: {
    readonly input: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
    readonly requestId?: string;
    readonly parentExecution?: ReviewEvidenceExecution;
    readonly assertActive?: () => Promise<void>;
    readonly retryProviderRequest?: boolean;
    readonly retryPendingEffects?: boolean;
    readonly reviewFeedback?: string;
    readonly expertBotPrompt?: string;
    readonly cyclePlan: Readonly<Record<string, unknown>>;
    readonly worldview: Readonly<Record<string, unknown>>;
    readonly character: Readonly<Record<string, unknown>>;
    readonly tianyanContext: string;
  }): Promise<{
    readonly content: string;
    /** 同一次调用产出的新登场智能体卡（正文末尾 <AGENTS_JSON> 块解析）。 */
    readonly agents?: ReadonlyArray<Record<string, unknown>>;
    readonly profileChanges?: ReadonlyArray<import("../agents/agent-sync.js").AgentProfileChange>;
    readonly profileSyncError?: string;
    readonly chapterChangesWarnings?: readonly string[];
    readonly chapterRelations?: ReadonlyArray<Record<string, unknown>>;
    readonly usage: unknown;
    readonly reviewEvidence?: ReviewEvidenceReport;
    readonly reviewEvidenceRefs?: ReadonlyArray<ReviewEvidenceRef>;
    readonly reportProgress?: (event: CreationProgressEvent) => void;
    readonly flushProgress?: () => Promise<void>;
  }>;
}

/** 创建正文 step handler。 */
export function createChapterWriteHandler(port: ChapterWritePort, options: {
  enhanceGraph?: (input: CreationGraphProjectionInput) => Promise<void>;
} = {}): Pick<CreationLoopStepHandlers, "chapter_write"> {
  return {
    chapter_write: async (execution) => {
      // 当前章所属卷的 chapter_plan:步骤 id 带卷首章号(chapter_plan-1/2/...),
      // 必须按章号匹配当前卷,不能查无编号的 "chapter_plan"(旧代码 bug:
      // confirmedOutputs 的 key 是 "chapter_plan-N",永远查不到 → 章节正文必挂)。
      const cyclePlan = findCurrentCyclePlan(execution);
      const bookIdForSim = typeof execution.input.bookId === "string" ? execution.input.bookId : "";
      // 草稿行机制(2026-10-29 老板裁决):文件检查点退役,付费产物(预演/正文)进 PG 草稿行。
      const generationRevision = String(execution.input.chapterGenerationRevision ?? `${execution.context.workflowId}:initial`);
      const draftRow = bookIdForSim ? await loadChapterDraft(bookIdForSim, Number(execution.input.chapterNumber)) : null;
      const worldview = readConfirmedOutput(execution, "worldview");
      // 智能体 = 智能体(合二为一):从世界观 + 大纲的结构化实体合并,
      // 不再有独立的角色设计步骤。
      const outline = readConfirmedOutput(execution, "outline");
      // 优先按章纲出场名单（本循环实际参与）从 agent_cards 取完整档案供正文消费；
      // 无名单/无缓存时兜底用世界观+大纲结构化实体合并。
      const cyclePlanAgents = Array.isArray((cyclePlan as { agents?: unknown }).agents)
        ? (cyclePlan as { agents: ReadonlyArray<{ name?: string; roleInCycle?: string }> }).agents
        : [];
      let character = await loadChapterAgents(bookIdForSim, cyclePlanAgents, worldview, outline, { signal: execution.context.signal, assertActive: execution.context.assertActive });
      const simDir = typeof execution.input.tianyanSimDir === "string"
        ? execution.input.tianyanSimDir.trim()
        : "";
      let tianyanContext = simDir
        ? renderTianyanContext(readTianyanTrajectoryInput(simDir))
        : "";
      // 文档 2.7 正文行:每章前场景预演(3 轮)——当前章场景+智能体 → 素材附入正文上下文。
      // 预演先尝试补充素材；不可用时按已确认章纲继续。
      // hooks 从注册表按 bookId 查(不随 workflow input 序列化——函数序列化即丢)。
      const preChapter = getSimulationHooks(bookIdForSim)?.preChapterSimulation;
      // fast 策略直出(不需要仿真);simulate 预演是素材不是闸门——钩子缺失属基础设施故障,
      // 与「配置停用」同路径:跳过推演按章纲直写(2026-10-15 老板裁决:不许拿守卫拦用户的章)。
      if (execution.input.strategy !== "fast" && preChapter) {
        // simDir 由 server 回调兜底(缺失时补跑延后流水线)——adapter 不拦截。
        const chapterNumber = Number(execution.input.chapterNumber);
        const cyclePlanText = JSON.stringify(cyclePlan ?? {}).slice(0, 4000);
        // 串行尝试预演，再把可用素材或缺失说明交给正文 Agent。
        const generateSimulation = async () => {
        let preSummary: string;
        let simulationDisabled = false;
        try {
          preSummary = await withLlmCallScope({ stage: "chapter.simulation" }, () => preChapter({
            signal: execution.context.signal,
            bookId: bookIdForSim,
            simDir,
            chapterNumber: Number.isInteger(chapterNumber) ? chapterNumber : 1,
            cyclePlanText,
          }));
        } catch (error) {
          preSummary = simulationFallback(error, execution.context.signal);
          simulationDisabled = !preSummary;
        }
        return { preSummary, simulationDisabled };
        };
        // 预演是付费产物:先查草稿行同世代结果,有则复用,没有跑完立刻入库(重试不重付)。
        const priorSim = draftRow && draftRow.generationRevision === generationRevision
          && draftRow.simulation && typeof draftRow.simulation === "object"
          ? draftRow.simulation as { preSummary?: string; simulationDisabled?: boolean } : undefined;
        const { preSummary, simulationDisabled } = priorSim
          ? { preSummary: String(priorSim.preSummary ?? ""), simulationDisabled: Boolean(priorSim.simulationDisabled) }
          : await (async () => {
            const result = await generateSimulation();
            if (bookIdForSim) await saveChapterDraftSimulation({
              bookId: bookIdForSim, chapterNumber: Number(execution.input.chapterNumber),
              generationRevision, simulation: result,
            }).catch(() => undefined);
            return result;
          })();
        if (!simulationDisabled) {
          // 仿真成功但无实质素材(低轮次轻推演):放行直接生成,不中断。
          if (!preSummary?.trim()) {
            console.log(`[creation-loop] pre-chapter simulation empty (low rounds): ${bookIdForSim} chapter ${chapterNumber || "?"}`);
          } else {
            tianyanContext = `${tianyanContext}\n\n${preSummary.trim()}`;
          }
        }
      }
      const generation = await port.writeChapter({
        input: execution.input,
        signal: execution.context.signal,
        requestId: execution.context.requestId,
        parentExecution: {
          workflowId: execution.context.workflowId,
          stepId: execution.context.stepId,
          attempt: execution.context.attempt,
        },
        retryProviderRequest: execution.context.retryProviderRequest,
        retryPendingEffects: execution.retryPendingEffects,
        assertActive: execution.context.assertActive,
        reviewFeedback: execution.reviewFeedback,
        expertBotPrompt: execution.expertBotPrompt,
        // 本章章纲:chapter_plan 的 active_chapter 只覆盖第 1 章(卷首章),
        // 后续章必须按 chapterNumber 从 chapters 列表取对应章纲——否则
        // 第 2/3/4 章全部消费第 1 章章纲(标题/冲突全错,章节名重复)。
        cyclePlan: chapterOutlineFor(execution, cyclePlan),
        worldview,
        character,
        tianyanContext,
      });
      try {
      const output: Record<string, unknown> = {
        content: generation.content,
        wordCount: countChapterLength(generation.content, execution.input.language === "en" ? "en_words" : "zh_chars"),
        ...(generation.chapterRelations !== undefined ? { relations: generation.chapterRelations } : {}),
        ...(generation.chapterChangesWarnings?.length ? { chapterChangesWarnings: generation.chapterChangesWarnings, pendingEffects: true } : {}),
        ...(generation.reviewEvidence ? { reviewEvidence: generation.reviewEvidence } : {}),
        ...(generation.reviewEvidenceRefs?.length ? { reviewEvidenceRefs: generation.reviewEvidenceRefs } : {}),
      };
      // 正文产出后：统一智能体组件同步——同一次产出的 agents（正文末尾 AGENTS_JSON 块）
      // 直接落卡（roles 路径跳过提取）；名单内进化/跳过、名单外生成（正文阶段不派生）。
      // 失败只告警不阻塞正文落盘（下一循环/章纲步骤可补），但要把失败写进步骤产出，
      // 让发布模板前的门禁能显式告知用户「档案同步失败过」。
      let agentSyncError: string | undefined = generation.profileSyncError;
      let agentSyncResult: SyncResult | undefined;
      if (bookIdForSim) {
        const agentSync = getAgentSync();
        if (agentSync) {
          try {
            generation.reportProgress?.({stage:"agent-sync",status:"running",message:"正在同步本章新出现或发生变化的智能体档案与图谱。"});
            const sync = async () => {
              await execution.context.assertActive?.();
              let cause: unknown;
              try {
                agentSyncResult = await withLlmCallScope({ stage: "chapter.agent-sync" }, () => agentSync.syncAfterStep(bookIdForSim, {
                  stepType: "chapter_write", outputText: generation.content,
                  profileChanges: generation.profileChanges ?? [],
                  signal: execution.context.signal, assertActive: execution.context.assertActive,
                  // 草稿行机制:不再注入检查点 facts——agent-sync 幂等重跑。
                  manifest: cyclePlanAgents.length > 0
                    ? cyclePlanAgents.filter((a): a is { name: string; roleInCycle?: string } => typeof a.name === "string" && !!a.name.trim()) : undefined,
                  roles: generation.agents?.map(card => ({ ...card, uid: undefined, agent_uid: undefined })), derive: false,
                }));
              } catch (error) { cause = error; }
              if (cause) throw cause;
              execution.context.signal.throwIfAborted();
              await execution.context.assertActive?.();
              if (agentSyncResult?.status === "partial") throw new Error(agentSyncResult.items.filter(item => item.status === "failed" || item.status === "pending").map(item => `${item.name}：${item.error ?? item.status}`).join("；"));
              if (generation.profileSyncError) throw new Error(generation.profileSyncError);
            };
            await sync();
            generation.reportProgress?.({stage:"agent-sync",status:"done",message:"本章智能体档案同步完成。"});
          } catch (error) {
            execution.context.signal.throwIfAborted();
            await execution.context.assertActive?.();
            agentSyncError = error instanceof Error ? error.message : String(error);
            console.warn(`[agent-sync] chapter_write sync skipped (non-blocking): ${agentSyncError}`);
            generation.reportProgress?.({stage:"agent-sync",status:"error",message:`正文已保存，智能体档案同步未完成：${agentSyncError}`});
          }
        }
      }
      if (agentSyncError) {
        output.agentSync = { ok: false, error: agentSyncError, ...(agentSyncResult ? { items: agentSyncResult.items } : {}) };
        output.pendingEffects = true;
      } else {
        output.agentSync = { ok: true, ...(agentSyncResult ? {items:agentSyncResult.items} : {}) };
      }
      const graphId = typeof execution.input.tianyanGraphId === "string" ? execution.input.tianyanGraphId : "";
      if (options.enhanceGraph && graphId) {
        try {
          await options.enhanceGraph({ graphId, bookId: bookIdForSim, stepType: "chapter_write", output,
            text: generation.content, signal: execution.context.signal, assertActive: execution.context.assertActive });
          output.graphSync = { ok: true };
        } catch (error) {
          execution.context.signal.throwIfAborted();
          await execution.context.assertActive?.();
          output.graphSync = { ok: false, error: error instanceof Error ? error.message : String(error) };
          output.pendingEffects = true;
        }
      }
      const usage = agentSyncResult?.usage ? mergeWorkflowUsage(generation.usage as WorkflowUsage, agentSyncResult.usage) : generation.usage as WorkflowUsage;
      generation.reportProgress?.({stage:"archive",status:"running",message:"正在保存本章工作流结果，完成后交给你审阅。"});
      await execution.context.assertActive?.();
      const artifact = await observeExecutionSpan('chapter.archive',{bookId:bookIdForSim,stepId:execution.context.stepId},()=>execution.context.artifacts.write({
        workflowId: execution.context.workflowId,
        stepId: execution.context.stepId,
        artifactId: `${execution.context.stepId}-result`,
        kind: "creation-loop-chapter-write",
        schemaVersion: 1,
        relativePath: `${execution.context.stepId}.json`,
        content: `${JSON.stringify(output, null, 2)}\n`,
      }));
      await execution.context.assertActive?.();
      generation.reportProgress?.({stage:"archive",status:"done",message:"本章产出与执行记录已保存。"});
      // 循环卷推进:每章写完后 continuation 追加下一章;若当前章是该循环卷
      // 末章,插入下一循环卷的 chapter_plan(第 N+1 轮,承上启下)。
      const currentChapter = readPositiveInteger(execution.input.chapterNumber, "chapterNumber");
      if (currentChapter >= Number(execution.input.targetChapters)) {
        return { artifacts: [artifact], output, usage };
      }
      const cycleChapters = Array.isArray((cyclePlan as { chapters?: unknown }).chapters)
        ? (cyclePlan as { chapters: ReadonlyArray<{ chapter_num?: unknown }> }).chapters
        : [];
      const lastChapter = Math.max(
        0,
        ...cycleChapters.map((c) => typeof c.chapter_num === "number" ? c.chapter_num : 0),
      );
      const atCycleEnd = currentChapter >= lastChapter && lastChapter > 0;
      const nextSteps = atCycleEnd
        ? [
          {
            id: `chapter_plan-${currentChapter + 1}`,
            type: "chapter_plan" as const,
            version: 1,
            input: { ...execution.input, chapterNumber: currentChapter + 1 },
            requiresReview: !isAutoApproved(execution),
          },
          {
            id: `chapter_write-${currentChapter + 1}`,
            type: "chapter_write" as const,
            version: 1,
            input: { ...execution.input, chapterNumber: currentChapter + 1 },
            requiresReview: !isAutoApproved(execution),
          },
        ]
        : [{
          id: `chapter_write-${currentChapter + 1}`,
          type: "chapter_write" as const,
          version: 1,
          input: { ...execution.input, chapterNumber: currentChapter + 1 },
          requiresReview: !isAutoApproved(execution),
        }];
      return {
        artifacts: [artifact],
        output,
        usage,
        continuation: { beforeStepId: "anchor", steps: nextSteps },
      };
      } catch (error) {
        generation.reportProgress?.({stage:"archive",status:"error",message:`本章收尾失败：${error instanceof Error ? error.message : String(error)}`});
        throw error;
      } finally { await generation.flushProgress?.(); }
    },
  };
}

/** 读已确认步骤的 output。 */
/**
 * 正文消费智能体：优先按章纲出场名单（本循环实际参与）从 agent_cards 取完整档案，
 * 无名单/无缓存/取不到时兜底用世界观+大纲结构化实体合并。
 * 返回结构兼容 writeChapter 的 character 参数（roles 数组）。
 */
async function loadChapterAgents(
  bookId: string,
  manifest: ReadonlyArray<{ name?: string; roleInCycle?: string }>,
  worldview: Readonly<Record<string, unknown>>,
  outline: Readonly<Record<string, unknown>>,
  execution?: AgentSyncExecution,
): Promise<Readonly<Record<string, unknown>>> {
  const fallback = buildAgentsFromOutputs(worldview, outline);
  if (!bookId || manifest.length === 0) return fallback;
  const agentSync = getAgentSync();
  if (!agentSync) return fallback;
  try {
    const targeted = typeof agentSync.readProfilesForObservation === "function";
    const records = targeted
      ? await agentSync.readProfilesForObservation(bookId, manifest.flatMap(item => item.name ? [{ name: item.name }] : []), execution)
      : await agentSync.load(bookId);
    const cards = records.map(record => ({ ...record, ...normalizeAgentRecord(record) }));
    if (cards.length === 0) return fallback;
    const byName = new Map(cards.map((c) => [c.name, c]));
    // 角色在历次推演里沉淀的手段与吃过的亏挂在名册卡上（快照里没有）：本章出场的角色带上，写出来的言行与经历一致。
    const { memories, realms } = await chapterAgentMemories(bookId, manifest.flatMap(item => item.name ? [item.name] : []), targeted ? records : undefined);
    execution?.signal?.throwIfAborted(); await execution?.assertActive?.();
    const listed: Array<Record<string, unknown>> = [];
    for (const m of manifest) {
      if (!m.name) continue;
      const card = byName.get(m.name);
      if (!card) continue;
      listed.push({
        ...(typeof card.uid === "string" ? { uid: card.uid } : {}),
        name: card.name,
        type: card.type,
        tier: card.tier,
        persona: card.persona,
        appearance: card.appearance,
        bio: card.bio,
        goal: card.goal,
        conflict: card.conflict,
        abilities: card.abilities,
        relationships: card.relationships,
        growth: card.growth,
        plot_weight: card.plot_weight,
        flow_tags: card.flow_tags,
        ...(memories.get(card.name) ? { memory: memories.get(card.name) } : {}),
        // 当前境界（境界天梯）：本章没标突破就不许越级。
        ...(realms.get(card.name) ? { currentRealm: realms.get(card.name) } : {}),
        ...(m.roleInCycle ? { roleInCycle: m.roleInCycle } : {}),
      });
    }
    return listed.length > 0
      ? { roles: listed, source: "cycle-manifest" }
      : fallback;
  } catch {
    execution?.signal?.throwIfAborted(); await execution?.assertActive?.();
    return fallback;
  }
}

/** 名册里各角色的记忆摘要与当前境界（读失败不影响写正文）。 */
async function chapterAgentMemories(bookId: string, names: ReadonlyArray<string>, profiles?: ReadonlyArray<Record<string, unknown>>): Promise<{ memories: ReadonlyMap<string, string>; realms: ReadonlyMap<string, string> }> {
  try {
    const { readBookAgentProfiles } = await import("../db/agent-store.js");
    const { renderAgentMemoryDigest, readAgentMemoryDigest } = await import("../agent-memory/digest.js");
    const { readCharacterRealm } = await import("../realm/ladder.js");
    const memories = new Map<string, string>();
    const realms = new Map<string, string>();
    for (const record of profiles ?? await readBookAgentProfiles(bookId, { names, boundOnly: true })) {
      if (typeof record.name !== "string") continue;
      const memory = renderAgentMemoryDigest(readAgentMemoryDigest(record.profileExtra), 600);
      if (memory) memories.set(record.name, memory);
      const realm = readCharacterRealm(record.profileExtra);
      if (realm) realms.set(record.name, `${realm.ladder}·${realm.current}（第${realm.sinceChapter}章起）`);
    }
    return { memories, realms };
  } catch {
    return { memories: new Map(), realms: new Map() };
  }
}

/**
 * 智能体 = 智能体(合二为一):从世界观(主角/反派/盟友/势力)+ 大纲(entities)
 * 的结构化实体合并成正文要消费的角色清单。角色设计独立步骤已移除。
 */
export function buildAgentsFromOutputs(
  worldview: Readonly<Record<string, unknown>>,
  outline: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const agents: Array<Record<string, unknown>> = [];
  const push = (item: Record<string, unknown>): void => {
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!name) return;
    if (agents.some((a) => String(a.name ?? "") === name)) return;
    agents.push(item);
  };
  // 完整智能体优先(智能体 = 智能体,14 字段)——正文写作消费的权威档案。
  // 先 push 智能体,后续世界观/大纲实体会因同名去重被跳过。
  const roleStr = (rec: Readonly<Record<string, unknown>>, k: string): string | undefined =>
    typeof rec[k] === "string" && rec[k].trim() ? (rec[k] as string).trim() : undefined;
  for (const role of (Array.isArray(outline.roles) ? outline.roles : [])) {
    if (!role || typeof role !== "object") continue;
    const rec = role as Readonly<Record<string, unknown>>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!name) continue;
    push({
      name,
      type: roleStr(rec, "type") ?? "Character",
      ...(rec.tier === "major" || rec.tier === "minor" ? { tier: rec.tier } : {}),
      ...(roleStr(rec, "persona") ? { persona: roleStr(rec, "persona") } : {}),
      ...(roleStr(rec, "appearance") ? { appearance: roleStr(rec, "appearance") } : {}),
      ...(roleStr(rec, "bio") ? { bio: roleStr(rec, "bio") } : {}),
      ...(roleStr(rec, "goal") ? { goal: roleStr(rec, "goal") } : {}),
      ...(roleStr(rec, "conflict") ? { conflict: roleStr(rec, "conflict") } : {}),
      ...(roleStr(rec, "abilities") ? { abilities: roleStr(rec, "abilities") } : {}),
      ...(roleStr(rec, "relationships") ? { relationships: roleStr(rec, "relationships") } : {}),
      ...(roleStr(rec, "growth") ? { growth: roleStr(rec, "growth") } : {}),
      ...(typeof rec.plot_weight === "number" ? { plot_weight: rec.plot_weight } : {}),
      ...(Array.isArray(rec.flow_tags) ? { flow_tags: rec.flow_tags as unknown[] } : {}),
      ...(roleStr(rec, "content") ? { content: roleStr(rec, "content") } : {}),
    });
  }
  const protagonist = typeof worldview.protagonist === "string" ? worldview.protagonist.trim() : "";
  if (protagonist) push({ name: protagonist, type: "Character", role: "protagonist" });
  const antagonist = typeof worldview.antagonist === "string" ? worldview.antagonist.trim() : "";
  if (antagonist) push({ name: antagonist, type: "Character", role: "antagonist" });
  const readEnt = (v: unknown): ReadonlyArray<{ name: string; description?: string }> => {
    if (!Array.isArray(v)) return [];
    return v.map((e): { name: string; description?: string } | null => {
      if (typeof e === "string" && e.trim()) return { name: e.trim() };
      if (e && typeof e === "object") {
        const r = e as { name?: unknown; description?: unknown };
        const name = typeof r.name === "string" ? r.name.trim() : "";
        if (!name) return null;
        return { name, ...(typeof r.description === "string" && r.description.trim() ? { description: r.description.trim() } : {}) };
      }
      return null;
    }).filter((e): e is { name: string; description?: string } => e !== null);
  };
  const allies = readEnt(worldview.allies);
  for (const a of allies) push({ name: a.name, type: "Character", ...(a.description ? { description: a.description } : {}) });
  const factions = readEnt(worldview.factions);
  for (const f of factions) push({ name: f.name, type: "Organization", ...(f.description ? { description: f.description } : {}) });
  for (const e of (Array.isArray(outline.entities) ? outline.entities : [])) {
    if (!e || typeof e !== "object") continue;
    const rec = e as Readonly<Record<string, unknown>>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!name) continue;
    push({
      name,
      type: typeof rec.type === "string" && rec.type.trim() ? rec.type : undefined,
      description: typeof rec.description === "string" ? rec.description : undefined,
    });
  }
  return { agents };
}

function readConfirmedOutput(
  execution: CreationLoopStepExecution,
  stepId: string,
): Readonly<Record<string, unknown>> {
  const output = execution.confirmedOutputs[stepId];
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    throw new Error(`Creation Loop confirmed ${stepId} output is invalid.`);
  }
  return output as Readonly<Record<string, unknown>>;
}

/**
 * 当前章所属循环卷的 chapter_plan 确认产出。
 * 步骤 id 形如 chapter_plan-<卷首章号>:当前章号落在该卷区间内时匹配它。
 * 找不到时回退到序号最大的 chapter_plan-N(首次运行时卷首章未知)。
 */
function findCurrentCyclePlan(execution: CreationLoopStepExecution): Readonly<Record<string, unknown>> {
  const keys = Object.keys(execution.confirmedOutputs).filter((key) => key.startsWith("chapter_plan-"));
  const chapterNumber = typeof execution.input.chapterNumber === "number"
    && Number.isInteger(execution.input.chapterNumber)
    ? execution.input.chapterNumber
    : 0;
  const candidates = keys
    .map((key) => ({ key, num: Number(key.slice("chapter_plan-".length)) }))
    .filter((candidate) => Number.isFinite(candidate.num));
  candidates.sort((a, b) => b.num - a.num);
  const current = chapterNumber > 0
    ? candidates.find((candidate) => candidate.num <= chapterNumber)
    : candidates[0];
  const key = current?.key;
  const output = key ? execution.confirmedOutputs[key] : undefined;
  const priorPlan = execution.input.priorChapterPlan as { chapter_num?: number } | undefined;
  if (!output && priorPlan?.chapter_num === chapterNumber) {
    return { active_chapter: priorPlan, chapters: [priorPlan] };
  }
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    throw new Error(`Creation Loop confirmed ${key ?? "chapter_plan"} output is invalid.`);
  }
  return output as Readonly<Record<string, unknown>>;
}

/** 读正整数(章节号等)。 */
function readPositiveInteger(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`Creation Loop ${name} must be a positive integer.`);
  }
  return value;
}

/**
 * 按当前章号取本章章纲(覆盖 active_chapter)。
 * chapter_plan 产出的结构:{cycle, chapter_range, chapters: [{chapter_num, title, purpose, ...}], active_chapter}。
 * active_chapter 是卷首章(第 1 章)章纲;第 N 章必须从 chapters 列表取第 N 章的
 * 规划——否则后续章沿用第 1 章标题/冲突(章节名重复「第一章 电视里的女人」)。
 * chapters 未命中(章号超出规划)时回退原 active_chapter。
 */
function chapterOutlineFor(
  execution: CreationLoopStepExecution,
  cyclePlan: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const chapterNumber = typeof execution.input.chapterNumber === "number"
    && Number.isInteger(execution.input.chapterNumber)
    ? execution.input.chapterNumber
    : 0;
  if (chapterNumber <= 0) return cyclePlan;
  const chapters = Array.isArray((cyclePlan as { chapters?: unknown }).chapters)
    ? (cyclePlan as { chapters: ReadonlyArray<Record<string, unknown>> }).chapters
    : [];
  const thisChapter = chapters.find((c) => Number(c.chapter_num) === chapterNumber);
  if (!thisChapter) return cyclePlan;
  const active = cyclePlan.active_chapter as Record<string, unknown> | undefined;
  if (Number(active?.chapter_num) === chapterNumber && Array.isArray(active?.scenes) && active.scenes.length) return cyclePlan;
  // 覆盖 active_chapter 为本章章纲(保留 cycle 其余字段)。
  return { ...cyclePlan, active_chapter: thisChapter };
}

/** approvalPolicy=auto 时步不要求人工确认。 */
function isAutoApproved(execution: CreationLoopStepExecution): boolean {
  return execution.input.approvalPolicy === "auto";
}

/** Only the file-backed agent sources mutated by the existing sync path. */
async function readAgentSources(bookId: string): Promise<Record<string, string>> {
  const persistence = getBookPersistence();
  const files = (await persistence.listFiles(bookId)).filter(path => (path.startsWith("roles/") || path === "story/tianyan/agent_cards.json") && /\.(md|json|txt)$/.test(path));
  const entries = await Promise.all(files.map(async path => [path, await persistence.readFile(bookId, path)] as const));
  return Object.fromEntries(entries.filter((entry): entry is readonly [string, string] => entry[1] !== null));
}
