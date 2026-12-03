/**
 * 卷与循环 executor，普通用户与会员共用。
 *
 * 消费已确认的世界观/书名/大纲/角色 + 天衍推演,按「卷与循环-Skill」产出
 * 一个可执行循环卷:`cycle`(轮纲,含卷/地图锚定)+ `chapter_range` +
 * `chapters`(10-15 章完整目录与摘要)+ `active_chapter`(当前章完整章纲)。
 *
 * 与旧体系(pipeline.planChapter 单章意图规划)完全解耦:这是七步编排的
 * 专属执行器；fast 跳过仿真并按当前小循环出目录，simulate 提前生成全书目录。
 */
import type { CreationLoopStepExecution, CreationLoopStepHandlers } from "./service.js";
import type { WorkflowUsage } from "../workflow/contracts.js";
import { getSimulationHooks } from "./simulation-hooks-registry.js";
import { simulationFallback } from "./simulation-hooks.js";
import { renderTianyanContext, readTianyanTrajectoryInput } from "./tianyan-input.js";
import { buildAgentsFromOutputs } from "./chapter-write-adapter.js";
import { createOutlineCheckpoints } from "./outline-checkpoints.js";
import { chapterDigest } from "./chapter-checkpoints.js";
import { mergeWorkflowUsage } from "../workflow/usage.js";
import type { SyncResult } from "../agents/agent-sync.js";
import { readFoundationRoles, type FoundationRole, type FoundationStructuredOutput, type CreationGraphProjectionInput } from "./foundation-adapter.js";
import { getAgentSync } from "./agent-sync-registry.js";

/** 卷与循环 Skill 要求的输出结构。 */
export interface CyclePlanOutput extends FoundationStructuredOutput {
  readonly roles?: readonly FoundationRole[];
  readonly pendingChapters?: readonly number[];
  /** Paid returned entries outside this cycle stay visible without becoming its chapter outlines. */
  readonly unassignedChapters?: ReadonlyArray<{ readonly chapter_num: number; readonly title: string; readonly summary: string }>;
  readonly pendingEffects?: boolean;
  readonly agentSync?: { readonly ok?: boolean };
  readonly graphSync?: { readonly ok?: boolean };
  /** 当前卷的小循环规划：structure 是轮次与章数，cycles 是逐批生成的目录（标题 + 摘要 + 核心事件 + 章尾钩子）。 */
  readonly volumePlan?: {
    /** Existing workflow rejection/revision identity; ordinary recovery keeps it unchanged. */
    readonly generationRevision?: string;
    readonly sourceKey: string;
    readonly volumeId: string;
    readonly cycles: readonly CyclePlanOutput[];
    readonly structure?: ReadonlyArray<{ readonly title: string; readonly goal: string; readonly chapterCount: number }>;
    readonly pendingChapters?: readonly number[];
    /** 卷前推演精华（每卷只推演一次，后续批次复用）。 */
    readonly simulation?: string;
  };
  /** 已生成目录（逐卷的 volumePlan）；仿真模式首次生成到最后一章。 */
  readonly catalog?: ReadonlyArray<NonNullable<CyclePlanOutput["volumePlan"]>>;
  readonly cycle: {
    readonly id: string;
    readonly index: number;
    readonly title: string;
    readonly target_word_count: number;
    readonly chapter_range: string;
    readonly cycle_goal: string;
    readonly core_conflict: string;
    readonly start_state: string;
    readonly end_state: string;
    readonly escalations: string;
    readonly midpoint_reversal: string;
    readonly climax: string;
    readonly settlement: string;
    readonly next_hook: string;
    readonly volume?: { readonly name: string; readonly region: string; readonly factions: string; readonly constraints: string };
    readonly big_cycle?: { readonly id: string; readonly title: string; readonly stage_goal: string; readonly position: number; readonly remaining_goal: string };
  };
  readonly chapter_range: string;
  /** 本循环出场智能体名单（随章纲同一次产出；仿真/正文按它按需参与）。
   * name 即图谱 Entity 关联键（graph_id=书id + name）。 */
  readonly agents?: ReadonlyArray<{
    readonly name: string;
    readonly roleInCycle?: string;
    readonly isNew?: boolean;
  }>;
  readonly chapters: ReadonlyArray<{
    readonly id: string;
    readonly chapter_num: number;
    readonly title: string;
    readonly role_in_cycle: string;
    readonly target_emotion: string;
    readonly summary: string;
    readonly purpose: string;
    readonly core_event: string;
    readonly state_delta: string;
    readonly ending_hook: string;
    readonly next_chapter_bridge: string;
  }>;
  readonly active_chapter?: {
    readonly summary?: string;
    readonly chapter_num: number;
    readonly title: string;
    readonly pov: string;
    readonly opening_hook: string;
    readonly five_part_arc: string;
    readonly scenes: ReadonlyArray<{ readonly scene_id: string; readonly purpose: string; readonly content: string; readonly outcome: string }>;
    readonly protagonist_reaction: string;
    readonly bystander_feedback: string;
    readonly reversal: string;
    readonly payoff: string;
    readonly gain_review: string;
    readonly foreshadow: ReadonlyArray<{ readonly hook_id: string; readonly action: "open" | "advance" | "resolve" | "defer" }>;
    readonly ending_hook: string;
  };
}

export type ChapterCatalogMode = "cycle" | "full";

export interface CyclePlanPort {
  generateCyclePlan(request: {
    readonly catalogMode?: ChapterCatalogMode;
    readonly input: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
    readonly requestId?: string;
    readonly execution?: { readonly workflowId: string; readonly attempt: number };
    readonly retryProviderRequest?: boolean;
    readonly reviewFeedback?: string;
    readonly worldview: Readonly<Record<string, unknown>>;
    readonly titleSynopsis: Readonly<Record<string, unknown>>;
    readonly outline: Readonly<Record<string, unknown>>;
    readonly character: Readonly<Record<string, unknown>>;
    readonly tianyanContext: string;
    /** 当前要推进的章号:据此定位属于哪个大循环(卷)的第几个小循环。 */
    readonly activeChapterNum: number;
    readonly cycleToComplete?: { readonly plan: CyclePlanOutput; readonly missingChapter: number };
    readonly previousPlans?: readonly CyclePlanOutput[] | AsyncIterable<CyclePlanOutput>;
    /** 每批目录已持久化后投影到宿主章节索引，不等整步完成。 */
    readonly onChapterPlan?: (batch: { readonly chapters: ReadonlyArray<Pick<CyclePlanOutput["chapters"][number], "chapter_num" | "title" | "summary" | "ending_hook">> }) => Promise<void>;
  }): Promise<{ readonly output: CyclePlanOutput; readonly usage: unknown }>;
}

/** 创建卷与循环 step handler。 */
export function createCyclePlanHandler(port: CyclePlanPort, options?: {
  enhanceGraph?: (input: CreationGraphProjectionInput) => Promise<void>;
}): Pick<CreationLoopStepHandlers, "chapter_plan"> {
  return {
    chapter_plan: async (execution) => {
      const worldview = readConfirmedOutput(execution, "worldview");
      const titleSynopsis = readConfirmedOutput(execution, "title_synopsis");
      const outline = readConfirmedOutput(execution, "outline");
      // 智能体 = 智能体(合二为一):角色设计步骤已移除,从世界观 + 大纲的结构化实体合并。
      const character = buildAgentsFromOutputs(worldview, outline);
      const simDir = typeof execution.input.tianyanSimDir === "string"
        ? execution.input.tianyanSimDir.trim()
        : "";
      const tianyanContext = simDir
        ? renderTianyanContext(readTianyanTrajectoryInput(simDir))
        : "";
      const generation = await port.generateCyclePlan({
        input: execution.input,
        signal: execution.context.signal,
        requestId: execution.context.requestId,
        execution: { workflowId: execution.context.workflowId, attempt: execution.context.attempt },
        retryProviderRequest: execution.context.retryProviderRequest,
        reviewFeedback: execution.reviewFeedback,
        worldview,
        titleSynopsis,
        outline,
        character,
        tianyanContext,
        activeChapterNum: readPositiveInteger(execution.input.chapterNumber, "chapterNumber"),
        cycleToComplete: execution.cycleToComplete,
        previousPlans: execution.cycleToComplete ? [] : execution.previousChapterPlans?.() ?? Object.entries(execution.confirmedOutputs)
          .filter(([key]) => key.startsWith("chapter_plan-"))
          .map(([, value]) => value as unknown as CyclePlanOutput),
      });
      const workflowOutput = { ...generation.output } as unknown as Record<string, unknown>;
      const syncResults: SyncResult[] = [];
      const recordSync = (result: SyncResult) => { syncResults.push(result); };
      // 文档 2.7 卷与循环行:产出后提取循环人物 → 新智能体(正文消费)。
      // hooks 从注册表按 bookId 查(不随 workflow input 序列化)。
      const bookIdForHooks = typeof execution.input.bookId === "string" ? execution.input.bookId : "";
      const roles = execution.cycleToComplete ? [] : readFoundationRoles(generation.output.roles);
      if (bookIdForHooks && roles.length) {
        try {
          const sync = getAgentSync();
          if (!sync) throw new Error("AgentSync 尚未连接；目录与同次档案已保留。");
          const checkpoints = await createOutlineCheckpoints({ bookId: bookIdForHooks,
            buildKey: `plan-roles-${chapterDigest({ workflowId: execution.context.workflowId, stepId: execution.context.stepId, workflowOutput })}`,
            signal: execution.context.signal, assertActive: execution.context.assertActive, attempt: execution.context.attempt,
            model: "chapter-plan-sync", metadata: {} });
          recordSync(await sync.syncAfterStep(bookIdForHooks, {
            stepType: "chapter_plan", outputText: JSON.stringify(workflowOutput),
            roles: roles.map(card => ({ ...card, uid: undefined, agent_uid: undefined })),
            structuredEntities: generation.output.entities,
            signal: execution.context.signal, assertActive: execution.context.assertActive, checkpoints,
          }));
        } catch (error) {
          execution.context.signal.throwIfAborted();
          await execution.context.assertActive?.();
          workflowOutput.pendingEffects = true;
          workflowOutput.agentSync = { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }
      // fast 策略直出(不需要仿真);simulate 的人物提取是增强不是闸门——
      // 钩子缺失属基础设施故障,跳过(人物由落卡路径兜底),不拦卷纲(2026-10-15 老板裁决)。
      if (!execution.cycleToComplete && execution.input.strategy !== "fast") {
        const postStep = getSimulationHooks(bookIdForHooks)?.postStepSimulation;
        if (postStep) {
          const simDir = typeof execution.input.tianyanSimDir === "string" ? execution.input.tianyanSimDir.trim() : "";
          const text = typeof workflowOutput === "object" && workflowOutput
            ? JSON.stringify(workflowOutput).slice(0, 6000)
            : "";
          // simDir 缺失不拦截:server 的 postStepSimulation hook 内部会 ensureTianyanSimDir
          // 兜底补跑;chapter_plan 分支本身不仿真(只提取循环人物)。
          try {
            const checkpoints = await createOutlineCheckpoints({ bookId: bookIdForHooks,
              buildKey: `plan-sync-${chapterDigest({ workflowId: execution.context.workflowId, stepId: execution.context.stepId, workflowOutput })}`,
              signal: execution.context.signal, assertActive: execution.context.assertActive, attempt: execution.context.attempt,
              model: "chapter-plan-sync", metadata: {} });
            await postStep({ bookId: bookIdForHooks, simDir, stepType: "chapter_plan", text, signal: execution.context.signal,
              assertActive: execution.context.assertActive, checkpoints, onAgentSyncResult: recordSync });
          } catch (error) {
            simulationFallback(error, execution.context.signal);
            workflowOutput.pendingEffects = true;
            workflowOutput.agentSync = { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        } else {
          console.log(`[creation-loop] chapter_plan post-step simulation hooks missing, skipping: ${bookIdForHooks || "(unknown)"}`);
        }
      }
      const partialItems = syncResults.filter(result => result.status === "partial").flatMap(result => result.items);
      if (partialItems.length) { workflowOutput.pendingEffects = true; workflowOutput.agentSync = { ok: false, items: partialItems,
        error: partialItems.filter(item => item.status === "pending" || item.status === "failed").map(item => `${item.name}：${item.error ?? item.status}`).join("；") };
      }
      const graphId = typeof execution.input.tianyanGraphId === "string" ? execution.input.tianyanGraphId : "";
      if (!execution.cycleToComplete && options?.enhanceGraph && graphId && (workflowOutput.agentSync as { ok?: boolean } | undefined)?.ok !== false) {
        try {
          await options.enhanceGraph({ graphId, bookId: bookIdForHooks, stepType: "chapter_plan",
            text: JSON.stringify(workflowOutput), output: workflowOutput,
            signal: execution.context.signal, assertActive: execution.context.assertActive });
        } catch (error) {
          execution.context.signal.throwIfAborted();
          await execution.context.assertActive?.();
          workflowOutput.pendingEffects = true;
          workflowOutput.graphSync = { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }
      execution.context.signal.throwIfAborted();
      await execution.context.assertActive?.();
      const artifact = await execution.context.artifacts.write({
        workflowId: execution.context.workflowId,
        stepId: execution.context.stepId,
        artifactId: `${execution.context.stepId}-result`,
        kind: "creation-loop-chapter-plan",
        schemaVersion: 1,
        relativePath: `${execution.context.stepId}.json`,
        content: `${JSON.stringify(workflowOutput, null, 2)}\n`,
      });
      return { artifacts: [artifact], output: workflowOutput, usage: syncResults.reduce((usage, result) => result.usage ? mergeWorkflowUsage(usage, result.usage) : usage, generation.usage as WorkflowUsage) };
    },
  };
}

/** 读正整数(章节号等)。 */
function readPositiveInteger(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`Creation Loop ${name} must be a positive integer.`);
  }
  return value;
}

/** 读已确认步骤的 output(从 confirmedOutputs)。 */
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
