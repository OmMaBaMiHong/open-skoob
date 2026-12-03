import { getBookPersistence } from "../state/book-persistence.js";
import type { WorkflowStepContext, WorkflowUsage } from "../workflow/contracts.js";
import type {
  CreationLoopStepExecution,
  CreationLoopStepHandlers,
} from "./service.js";
import { getSimulationHooks } from "./simulation-hooks-registry.js";
import { simulationFallback } from "./simulation-hooks.js";
import { createOutlineCheckpoints } from "./outline-checkpoints.js";
import { outlineGenerationKey } from "./outline-generation-key.js";
import { readTianyanTrajectoryInput, renderTianyanContext } from "./tianyan-input.js";
import { getAgentSync } from "./agent-sync-registry.js";
import { readBookRealmLadders, resolveWorldviewRealmLadders, writeBookRealmLadders } from "../realm/store.js";
import { parseRealmLadders } from "../realm/ladder.js";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chapterDigest } from "./chapter-checkpoints.js";
import { mergeWorkflowUsage } from "../workflow/usage.js";
import type { SyncResult } from "../agents/agent-sync.js";

export interface FoundationStructuredOutput {
  readonly entities?: ReadonlyArray<{ readonly name: string; readonly type?: string; readonly description?: string }>;
  readonly relations?: ReadonlyArray<{ readonly from: string; readonly to: string; readonly type: string; readonly evidence?: string; readonly chapters?: readonly number[] }>;
  readonly pendingEntities?: ReadonlyArray<{ readonly name: string; readonly type?: string; readonly description?: string }>;
}

export interface WorldviewFoundationOutput extends FoundationStructuredOutput {
  readonly roles?: ReadonlyArray<unknown>;
  readonly storyFrame: string;
  readonly bookRules: string;
  // D 合并:worldview 产出时同步生成的书名简介(经 readTitleSynopsis 归一),
  // title_synopsis 步骤据此继承,不再二次调 LLM。
  readonly titleSynopsis?: TitleSynopsisFoundationOutput;
  // 本体初始要素(意图卡后完整世界观)——仿真 seed_document 与本体底座。
  readonly worldSettings?: string;
  readonly powerSystem?: string;
  /** 境界天梯（模型原样产出，落盘前解析）。 */
  readonly realmLadder?: unknown;
  readonly factions?: ReadonlyArray<WorldEntity>;
  readonly coreConflict?: string;
  readonly protagonist?: string;
  readonly antagonist?: string;
  readonly allies?: ReadonlyArray<WorldEntity>;
  readonly locations?: ReadonlyArray<WorldEntity>;
  readonly artifacts?: ReadonlyArray<WorldEntity>;
}

export interface WorldEntity {
  readonly name: string;
  readonly description?: string;
  /** 改写自母本原型的实体标原型名（融合写「书名/原型名」）——落卡后自动挂到母本主身下面。 */
  readonly prototype?: string;
}

export interface TitleSynopsisCandidate {
  readonly title: string;
  readonly reason: string;
  readonly corePromise: string;
}

export interface TitleSynopsisFoundationOutput extends FoundationStructuredOutput {
  readonly roles?: ReadonlyArray<FoundationRole>;
  /** 候选书名(融合后:意图卡已定书名时可省;review 模式用户选择)。 */
  readonly candidates?: ReadonlyArray<TitleSynopsisCandidate>;
  /** 推荐书名(= selected_title,取自候选;auto 模式直接用)。 */
  readonly title: string;
  readonly synopsis: string;
}

export interface OutlineVolumeEntry {
  readonly id: string;
  readonly title: string;
  /** 章节范围,如 "1-80章"。 */
  readonly chapterRange: string;
  readonly goal: string;
  /** 卷(地图)锚定:该大循环发生的地域/场景容器。 */
  readonly volume?: { readonly name: string; readonly region?: string; readonly factions?: string; readonly constraints?: string };
}

export interface OutlineFoundationOutput extends FoundationStructuredOutput {
  readonly buildKey?: string;
  readonly volumeMap: string;
  readonly pendingHooks: string;
  /** 结构化大循环清单(含卷/地图锚定,卷与循环逐循环推进的依据)。 */
  readonly bigCycles?: ReadonlyArray<OutlineVolumeEntry>;
  /** 大纲涉及的实体(人物/势力/组织)——骨架调用带出的名字/类型/简介。 */
  readonly entities?: ReadonlyArray<{ readonly name: string; readonly type?: string; readonly description?: string }>;
  /** Same-response cards and already paid archives; missing cards remain pending. */
  readonly roles?: ReadonlyArray<FoundationRole>;
}

export interface FoundationRole {
  readonly tier: "major" | "minor";
  readonly name: string;
  /** 完整档案 Markdown(roles/*.md 与写作消费)。 */
  readonly content: string;
  // ── 统一智能体/智能体结构化字段(生成即校验,落 agent_cards.json) ──
  /** 分类(智能体类型 id,中文标签见 agentTypeLabel)。 */
  readonly type?: string;
  /** 人设:身份标签 + 性格 + 行事风格(表面↔内核)。 */
  readonly persona?: string;
  /** 外貌。 */
  readonly appearance?: string;
  /** 简介建议 500 字以内，字数不作为校验条件。 */
  readonly bio?: string;
  /** 目标:想要什么。 */
  readonly goal?: string;
  /** 冲突线:被什么/谁阻碍。 */
  readonly conflict?: string;
  /** 能力与资源:能力 + 关键物品。 */
  readonly abilities?: string;
  /** 关系:与他人/势力的关系。 */
  readonly relationships?: string;
  /** 成长弧线:起点→中点→高潮→终点(主要角色必填)。 */
  readonly growth?: string;
  /** 剧情参与权重(10-100)。 */
  readonly plot_weight?: number;
  /** 流派标签。 */
  readonly flow_tags?: ReadonlyArray<string>;
}

export interface CharacterFoundationOutput {
  readonly roles: ReadonlyArray<FoundationRole>;
}

export interface FoundationGeneration<Output> {
  readonly output: Output;
  readonly usage: WorkflowUsage;
}

export interface CreationFoundationRequest {
  readonly input: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  readonly execution?: Pick<WorkflowStepContext, "workflowId" | "stepId" | "attempt">;
  readonly requestId?: string;
  readonly retryProviderRequest?: boolean;
  readonly reviewFeedback?: string;
}

export interface CreationFoundationPort {
  generateWorldview(
    request: CreationFoundationRequest,
  ): Promise<FoundationGeneration<WorldviewFoundationOutput>>;
  generateTitleSynopsis(
    request: CreationFoundationRequest & { readonly worldview: WorldviewFoundationOutput },
  ): Promise<FoundationGeneration<TitleSynopsisFoundationOutput>>;
  generateOutline(
    request: CreationFoundationRequest & {
      readonly worldview: WorldviewFoundationOutput;
      readonly titleSynopsis: TitleSynopsisFoundationOutput;
    },
  ): Promise<FoundationGeneration<OutlineFoundationOutput>>;
  generateCharacters(
    request: CreationFoundationRequest & {
      readonly worldview: WorldviewFoundationOutput;
      readonly titleSynopsis: TitleSynopsisFoundationOutput;
      readonly outline: OutlineFoundationOutput;
    },
  ): Promise<FoundationGeneration<CharacterFoundationOutput>>;
  /** 派生子智能体(完整模板)——novel_pipeline_derive 工具。bookId 供服务端解析模型。 */
  deriveCharacterCards(input: {
    readonly bookId: string;
    readonly entityName: string;
    readonly entityType: string;
    readonly count: number;
    readonly genreId: string;
    readonly language: "zh" | "en";
    readonly signal?: AbortSignal;
    readonly requestId?: string;
  }): Promise<FoundationGeneration<CharacterFoundationOutput>>;
}

export interface CreationGraphProjectionInput {
  readonly graphId: string;
  readonly text: string;
  readonly bookId?: string;
  readonly stepType?: string;
  readonly output?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
  readonly assertActive?: () => Promise<void>;
}

export function createFoundationHandlers(
  port: CreationFoundationPort,
  options?: {
    /** Project same-response relations after profile writes; missing data stays pending. */
    readonly enhanceGraph?: (input: CreationGraphProjectionInput) => Promise<void>;
  },
): Pick<CreationLoopStepHandlers, "worldview" | "title_synopsis" | "outline"> {
  const enhanceGraph = options?.enhanceGraph;
  // Structured profiles go through AgentSync first; the shared graph hook only
  // projects the same paid response and never asks another model to extract it.
  const enhanceAfter = async (
    execution: CreationLoopStepExecution,
    text: string,
    stepType: string,
    output: Readonly<Record<string, unknown>>,
  ): Promise<boolean> => {
    if (!enhanceGraph) return true;
    const graphId = typeof execution.input.tianyanGraphId === "string"
      ? execution.input.tianyanGraphId.trim()
      : "";
    const bookId = typeof execution.input.bookId === "string"
      ? execution.input.bookId.trim()
      : undefined;
    if (!graphId || !text.trim()) return true;
    try {
      await enhanceGraph({ graphId, text, output, ...(bookId ? { bookId } : {}), stepType, signal: execution.context.signal, assertActive: execution.context.assertActive });
      return true;
    } catch (error) {
      execution.context.signal.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[tianyan] foundation graph enhance skipped: ${message}`);
      return false;
    }
  };
  return {
    worldview: async (execution) => {
      validateFoundationInput(execution.input);
      // 意图卡三选一:用确认后的书名(confirmedOutputs.intent.title——review 端点写回),
      // 不用建书时初始 title(用户可能改选候选)。
      const input = withConfirmedIntentTitle(execution);
      const { executionGuidance: _correction, ...stableInput } = input;
      const generationDependency = { input: stableInput, reviewFeedback: execution.reviewFeedback ?? null };
      const generationCheckpoints = await createOutlineCheckpoints({ bookId: String(input.bookId),
        buildKey: `worldview-${chapterDigest({ workflowId: execution.context.workflowId, stepId: execution.context.stepId, ...generationDependency })}`,
        signal: execution.context.signal, assertActive: execution.context.assertActive, attempt: execution.context.attempt,
        model: "foundation-worldview", metadata: {},
      });
      let generationUsage: WorkflowUsage = { tokens: 0, costUsd: 0 };
      const generation = await generationCheckpoints.stage("generation", generationDependency, readWorldview, async () => {
        const generated = await port.generateWorldview({
          input, signal: execution.context.signal, requestId: execution.context.requestId,
          execution: execution.context,
          retryProviderRequest: execution.context.retryProviderRequest, reviewFeedback: execution.reviewFeedback,
        });
        generationUsage = generated.usage;
        return generated;
      });
      const output = readWorldview(generation.output);
      // 境界天梯：模型给的 → 书里已有的（同人 / 续作继承的母本天梯）→ 流派默认；
      // 落 story/realm-ladder.json，后续目录 / 正文 / 结算都读它。
      const bookIdForLadder = typeof input.bookId === "string" ? input.bookId : "";
      const fromModel = parseRealmLadders(output.realmLadder, "written");
      const existing = !fromModel && bookIdForLadder ? await readBookRealmLadders(bookIdForLadder) : null;
      const ladders = fromModel ?? existing ?? resolveWorldviewRealmLadders(undefined, typeof input.genreId === "string" ? input.genreId : undefined);
      if (ladders && bookIdForLadder && ladders !== existing) {
        await writeBookRealmLadders(bookIdForLadder, ladders).catch((error: unknown) => {
          console.warn(`[realm] ${bookIdForLadder} 境界天梯落盘失败：${error instanceof Error ? error.message : String(error)}`);
        });
      }
      // 世界观先审阅，书名简介由下一步骤生成；旧产物的 titleSynopsis 仍可继承。
      // 本体初始(9 要素结构化分节):世界观作为仿真 seed_document 与本体底座——
      // 世界设定/力量体系/势力/核心冲突/主角/反派/盟友/地点/物品概念,后续大纲/正文持续回填。
      const worldviewLines = [
        `## 世界设定\n${output.worldSettings ?? output.storyFrame}`,
        ...(output.powerSystem ? [`## 力量体系\n${output.powerSystem}`] : []),
        ...(ladders ? [`## 境界天梯\n${ladders.ladders.map((ladder) => `${ladder.role === "main" ? "主线" : "副线"}·${ladder.name}：${ladder.tiers.map((tier) => tier.name).join(" → ")}`).join("\n")}`] : []),
        ...(output.coreConflict ? [`## 核心冲突\n${output.coreConflict}`] : []),
        ...(output.factions && output.factions.length > 0 ? [`## 势力\n${output.factions.map((f) => f.prototype ? `${f.name}⟨原型:${f.prototype}⟩` : f.name).join("、")}`] : []),
        ...(output.protagonist ? [`## 主角\n${output.protagonist}`] : []),
        ...(output.antagonist ? [`## 反派/对立\n${output.antagonist}`] : []),
        ...(output.allies && output.allies.length > 0 ? [`## 盟友\n${output.allies.map((a) => a.prototype ? `${a.name}⟨原型:${a.prototype}⟩` : a.name).join("、")}`] : []),
        ...(output.locations && output.locations.length > 0 ? [`## 关键地点\n${output.locations.map((l) => l.prototype ? `${l.name}⟨原型:${l.prototype}⟩` : l.name).join("、")}`] : []),
        ...(output.artifacts && output.artifacts.length > 0 ? [`## 物品/概念\n${output.artifacts.map((a) => a.prototype ? `${a.name}⟨原型:${a.prototype}⟩` : a.name).join("、")}`] : []),
        `## 世界规则\n${output.bookRules}`,
      ].join("\n");
      // 统一智能体组件：世界观同一次产出的完整智能体卡（roles）直接落卡。
      let profileSync: SyncResult | undefined;
      let profileSyncError: string | undefined;
      try {
        const roles = (output as { roles?: ReadonlyArray<Record<string, unknown>> }).roles;
        const bookIdForSync = typeof execution.input.bookId === "string" ? execution.input.bookId : "";
        if (bookIdForSync && roles && roles.length > 0) {
          const agentSync = getAgentSync();
          if (!agentSync) throw new Error("AgentSync 尚未连接；世界观已保留，恢复同步后继续。");
          if (agentSync) {
            const syncCheckpoints = await createOutlineCheckpoints({ bookId: bookIdForSync,
              buildKey: `worldview-sync-${chapterDigest({ workflowId: execution.context.workflowId, stepId: execution.context.stepId, output })}`,
              signal: execution.context.signal, assertActive: execution.context.assertActive, attempt: execution.context.attempt,
              model: "worldview-sync", metadata: {} });
            profileSync = await agentSync.syncAfterStep(bookIdForSync, {
              stepType: "worldview",
              outputText: worldviewLines,
              roles: roles.map(card => ({ ...card, uid: undefined, agent_uid: undefined })),
              signal: execution.context.signal, assertActive: execution.context.assertActive, checkpoints: syncCheckpoints,
            });
          }
        }
      } catch (error) {
        execution.context.signal.throwIfAborted();
        await execution.context.assertActive?.();
        profileSyncError = error instanceof Error ? error.message : String(error);
      }
      // 世界观后不仿真(与大纲前仿真同区间——智能体未新增——数据一样——一次即可)。
      // User-selected simulation remains in its existing pre-outline stage.
      const graphSynced = !profileSyncError && profileSync?.status !== "partial"
        ? await enhanceAfter(execution, worldviewLines, "worldview", output as unknown as Readonly<Record<string, unknown>>) : false;
      const audit = auditFoundationOutput("worldview", output as unknown as Readonly<Record<string, unknown>>);
      const outputWithAudit = { ...output,
        ...(!graphSynced ? { pendingEffects: true, graphSync: { ok: false, error: "结构化关系投影未完成，原产物已保留。" } } : {}),
        ...(audit.length > 0 ? { audit: audit.map((a) => `${a.rule}:${a.message}`) } : {}),
        ...profileSyncEffects(profileSync, profileSyncError),
      };
      return persistGeneration(execution, "worldview", outputWithAudit, profileSync?.usage ? mergeWorkflowUsage(generationUsage, profileSync.usage) : generationUsage);
    },
    title_synopsis: async (execution) => {
      const worldview = readConfirmedWorldview(execution);
      validateFoundationInput(execution.input);
      // D 合并:worldview 产出已含简介(合并一次生成)——直接继承,不再二次确认。
      const inherited = (worldview as WorldviewFoundationOutput & {
        titleSynopsis?: TitleSynopsisFoundationOutput;
      }).titleSynopsis;
      if (!execution.reviewFeedback?.trim() && inherited && typeof inherited.title === "string" && inherited.title.trim()
        && typeof inherited.synopsis === "string" && inherited.synopsis.trim()) {
        return persistGeneration(
          execution,
          "title-synopsis",
          inherited,
          // 继承不新增 token;usage 必须非负整数(事件读回校验)。
          { tokens: 0, costUsd: 0 },
        );
      }
      const titleInput = withConfirmedIntentTitle(execution);
      const dependency = { input: titleInput, worldview, reviewFeedback: execution.reviewFeedback ?? null };
      const checkpoints = await createOutlineCheckpoints({ bookId: String(execution.input.bookId),
        buildKey: `title-${chapterDigest({ workflowId: execution.context.workflowId, stepId: execution.context.stepId, ...dependency })}`,
        signal: execution.context.signal, assertActive: execution.context.assertActive, attempt: execution.context.attempt,
        model: "title-synopsis", metadata: {} });
      const generation = await checkpoints.stage("generation", dependency, readTitleSynopsis, () => port.generateTitleSynopsis({
        input: titleInput, signal: execution.context.signal, requestId: execution.context.requestId,
        execution: execution.context,
        retryProviderRequest: execution.context.retryProviderRequest, reviewFeedback: execution.reviewFeedback, worldview,
      }));
      // 意图卡已定书名、且作者没提改名意见时，这一步只完善简介：书名就是那个定稿，
      // 模型顺手多给的候选一律丢掉——留着会让前端显示"还能再选"，而那个选择早已作过。
      const confirmedTitle = ((withConfirmedIntentTitle(execution).intentCard ?? {}) as { title?: unknown }).title;
      const keepConfirmed = !execution.reviewFeedback?.trim() && typeof confirmedTitle === "string" && confirmedTitle.trim();
      const parsed = readTitleSynopsis(generation.output);
      const output = keepConfirmed
        ? { ...parsed, title: (confirmedTitle as string).trim(), candidates: [] }
        : parsed;
      const knownNames = new Set([...readFoundationRoles(worldview.roles), ...readFoundationRoles(output.roles)].map(card => card.name));
      const pendingEntities = output.entities?.filter(entity => !knownNames.has(entity.name));
      let profileSync: SyncResult | undefined;
      let profileSyncError: string | undefined;
      if (output.roles?.length) {
        try {
          const sync = getAgentSync();
          if (!sync) throw new Error("AgentSync 尚未连接；书名简介与同次档案已保留。");
          profileSync = await sync.syncAfterStep(String(execution.input.bookId), {
            stepType: "title_synopsis", outputText: output.synopsis,
            roles: output.roles.map(card => ({ ...card, uid: undefined, agent_uid: undefined })),
            structuredEntities: output.entities, signal: execution.context.signal, assertActive: execution.context.assertActive, checkpoints,
          });
        } catch (error) {
          execution.context.signal.throwIfAborted();
          await execution.context.assertActive?.();
          profileSyncError = error instanceof Error ? error.message : String(error);
        }
      }
      const graphSynced = !profileSyncError && profileSync?.status !== "partial"
        ? await enhanceAfter(execution, output.synopsis, "title_synopsis", output as unknown as Readonly<Record<string, unknown>>) : false;
      return persistGeneration(execution, "title-synopsis", { ...output, ...profileSyncEffects(profileSync, profileSyncError),
        ...(pendingEntities?.length ? { pendingEntities } : {}),
        ...(!graphSynced ? { pendingEffects: true, graphSync: { ok: false, error: "结构化关系投影未完成，原产物已保留。" } } : {}),
      }, profileSync?.usage ? mergeWorkflowUsage(generation.usage, profileSync.usage) : generation.usage);
    },
    outline: async (execution) => {
      const worldview = readConfirmedWorldview(execution);
      const titleSynopsis = readConfirmedTitleSynopsis(execution);
      validateFoundationInput(execution.input);
      // 先尝试仿真补充冲突/事件素材；不可用时说明缺口并使用已确认的输入生成大纲。
      // hooks 从注册表按 bookId 查(不随 workflow input 序列化——函数序列化即丢)。
      let outlineInput = await withTianyanContext(execution.input);
      const bookIdForSim = typeof execution.input.bookId === "string" ? execution.input.bookId : "";
      // fast 直接生成；simulate 尽可能复用预演素材。
      if (execution.input.strategy !== "fast") {
        const buildKey = `pre-outline-${outlineGenerationKey({ input: outlineInput, signal: execution.context.signal, reviewFeedback: execution.reviewFeedback, worldview, titleSynopsis })}`;
        const checkpoints = await createOutlineCheckpoints({ bookId: bookIdForSim, buildKey, signal: execution.context.signal, model: "simulation-hooks", metadata: {} });
        // simDir 由 server 回调兜底(缺失时补跑延后流水线)——adapter 只透传。
        const simDir = typeof execution.input.tianyanSimDir === "string" ? execution.input.tianyanSimDir : "";
        const genre = typeof execution.input.genreId === "string" ? execution.input.genreId : "";
        const instruction = typeof execution.input.instruction === "string" ? execution.input.instruction : "";
        const summary = (await checkpoints.stage("pre-outline-simulation", buildKey, value => {
          if (typeof value !== "string") throw new Error("Pre-outline simulation summary must be a string.");
          return value;
        }, async () => {
          // 成功后即使重启未注册 hook 也能恢复；只有缺失/损坏单元才要求 hook。
          // 推演是素材不是闸门(2026-10-15 老板裁决):钩子缺失与配置停用同路径,跳过直出大纲。
          const preOutline = getSimulationHooks(bookIdForSim)?.preOutlineSimulation;
          if (!preOutline) {
            console.log(`[creation-loop] pre-outline simulation hooks missing, skipping: ${bookIdForSim || "(unknown)"}`);
            return { output: "", usage: { tokens: 0, costUsd: 0 } };
          }
          let output: string;
          try {
            output = await preOutline({ bookId: bookIdForSim, simDir, genre, instruction, checkpointKey: buildKey, signal: execution.context.signal });
          } catch (error) {
            output = simulationFallback(error, execution.context.signal);
          }
          // 仿真成功但无实质素材(低轮次轻推演——agent 可能全 do_nothing):
          // 缺失预演素材不阻断生成。
          if (!output?.trim()) {
            console.log(`[creation-loop] pre-outline simulation empty (low rounds): ${bookIdForSim}`);
          } else {
            console.log(`[creation-loop] pre-outline context prepared: ${bookIdForSim}`);
          }
          return { output, usage: { tokens: 0, costUsd: 0 } };
        })).output;
        if (summary.trim()) {
          outlineInput = { ...outlineInput, outlineSimulationContext: summary.trim() };
        }
      }
      const checkpoints = await createOutlineCheckpoints({
        bookId: String(outlineInput.bookId),
        buildKey: `post-outline-${outlineGenerationKey({ input: outlineInput, signal: execution.context.signal, reviewFeedback: execution.reviewFeedback, worldview, titleSynopsis })}`,
        signal: execution.context.signal, assertActive: execution.context.assertActive, attempt: execution.context.attempt, model: "foundation-postprocessing", metadata: {},
      });
      const generation = await checkpoints.stage("generation", { worldview, titleSynopsis }, readOutline, () => port.generateOutline({
        input: outlineInput,
        signal: execution.context.signal,
        execution: execution.context,
        requestId: execution.context.requestId,
        retryProviderRequest: execution.context.retryProviderRequest,
        reviewFeedback: execution.reviewFeedback,
        worldview,
        titleSynopsis,
      }));
      const output = readOutline(generation.output);
      // The artifact is available even when later profile writes are paused or fail.
      const hasProfiles = Boolean(String(execution.input.bookId ?? "") && output.roles?.length);
      const saved = await persistGeneration(execution, "outline", { ...output, ...(hasProfiles ? { pendingEffects: true } : {}) }, generation.usage);
      // 统一智能体组件：大纲同一次产出的完整智能体卡（roles）直接落卡。
      // Required profile writes retain their own receipts; failures return to the Agent.
      let profileSync: SyncResult | undefined;
      let profileSyncError: string | undefined;
      try {
        const roles = (output as { roles?: ReadonlyArray<Record<string, unknown>> }).roles;
        const bookIdForSync = typeof execution.input.bookId === "string" ? execution.input.bookId : "";
        if (bookIdForSync && roles && roles.length > 0) {
          const agentSync = getAgentSync();
          if (!agentSync) throw new Error("AgentSync 尚未连接；大纲已保存，恢复同步后继续。");
          {
            profileSync = await agentSync.syncAfterStep(bookIdForSync, {
              stepType: "outline",
              outputText: `${output.volumeMap}\n${output.pendingHooks}`,
              structuredEntities: (output as { entities?: ReadonlyArray<{ name: string; type?: string; description?: string }> }).entities,
              roles: roles.map(card => ({ ...card, uid: undefined, agent_uid: undefined })),
              signal: execution.context.signal,
              assertActive: execution.context.assertActive,
              checkpoints,
              onProgress: async (done, total) => {
                const path = ".runtime/outline-build.json";
                const raw = await getBookPersistence().readFile(bookIdForSync, path);
                const preview = raw ? JSON.parse(raw) as Record<string, unknown> : {};
                await getBookPersistence().putFile(bookIdForSync, path, JSON.stringify({
                  ...preview, ...(output.buildKey ? { buildKey: output.buildKey } : {}),
                  text: output.volumeMap, phase: "syncing", syncedCharacters: done,
                  charactersDone: total, charactersTotal: total,
                  done: output.bigCycles?.length ?? 1, total: output.bigCycles?.length ?? 1,
                }));
              },
            });
          }
        }
      } catch (error) {
        execution.context.signal.throwIfAborted();
        await execution.context.assertActive?.();
        profileSyncError = error instanceof Error ? error.message : String(error);
      }
      let enhancementUnavailable = false;
      try {
        if (profileSyncError || profileSync?.status === "partial") enhancementUnavailable = true;
        // The legacy enhancement receipt could mean an asynchronous NER was only
        // scheduled; it is not a receipt for these exact structured relationships.
        else await checkpoints.stage("structured-relations", output, value => {
          if (value !== true) throw new Error("Outline graph enhancement is pending.");
          return true;
        }, async () => {
          enhancementUnavailable = !await enhanceAfter(execution, `${output.volumeMap}\n${output.pendingHooks}`, "outline", output as unknown as Readonly<Record<string, unknown>>);
          if (enhancementUnavailable) throw new Error("Optional outline enhancement is unavailable.");
          return { output: true, usage: { tokens: 0, costUsd: 0 } };
        });
      } catch (error) {
        execution.context.signal.throwIfAborted();
        if (!enhancementUnavailable) throw error;
      }
      return hasProfiles || enhancementUnavailable ? persistGeneration(execution, "outline", { ...output, ...profileSyncEffects(profileSync, profileSyncError),
        ...(enhancementUnavailable ? { pendingEffects: true, graphSync: { ok: false, error: "结构化关系投影未完成，原产物已保留。" } } : {}),
      }, profileSync?.usage ? mergeWorkflowUsage(generation.usage, profileSync.usage) : generation.usage) : saved;
    },
  };
}

/**
 * 若 execution.input 声明 tianyanSimDir,读取天衍推演产物并注入
 * tianyan_context 字段(供 port 实现拼进 prompt)。无产物时保持 input 原样。
 */
async function withTianyanContext(
  input: Readonly<Record<string, unknown>>,
): Promise<Readonly<Record<string, unknown>>> {
  const simDir = input.tianyanSimDir;
  if (typeof simDir !== "string" || !simDir.trim()) return input;
  const context = renderTianyanContext(readTianyanTrajectoryInput(simDir));
  // P0-6:追加已确认设定清单(node_cards → books/<id>/story/rag-context.md),
  // LLM 基于已确认设定生成,不凭空。simDir = <root>/.skoob/tianyan-runs/<simId>,
  // projectRoot = simDir/../../..。
  let ragBlock = "";
  try {
    // 按书 id 从真相源读（以前从 simDir 反推项目根：线上 simDir 在 /tmp，路径永远不对，从未读到）。
    const bookId = typeof input.bookId === "string" ? input.bookId : "";
    if (bookId) {
      const raw = await getBookPersistence().readFile(bookId, "story/rag-context.md");
      if (raw?.trim()) ragBlock = `\n\n# 本书已确认设定(硬约束,不得更改)\n${raw.trim()}`;
    }
  } catch {
    // 读取失败不影响主流程
  }
  return { ...input, tianyan_context: context + ragBlock };
}

async function persistGeneration<Output extends object>(
  execution: CreationLoopStepExecution,
  kind: string,
  output: Output,
  usage: WorkflowUsage,
) {
  execution.context.signal.throwIfAborted();
  await execution.context.assertActive?.();
  execution.context.signal.throwIfAborted();
  const workflowOutput = readRecord(output, `${kind} output`);
  const artifact = await execution.context.artifacts.write({
    workflowId: execution.context.workflowId,
    stepId: execution.context.stepId,
    artifactId: `${execution.context.stepId}-result`,
    kind: `creation-loop-${kind}`,
    schemaVersion: 1,
    relativePath: `${execution.context.stepId}.json`,
    content: `${JSON.stringify(workflowOutput, null, 2)}\n`,
    // reject/resume 重跑:同 stepId 重新生成允许覆盖旧 artifact。
    overwrite: true,
  });
  return { artifacts: [artifact], output: workflowOutput, usage };
}

function profileSyncEffects(sync?: SyncResult, error?: string): Record<string, unknown> {
  if (!error && sync?.status !== "partial") return {};
  return { pendingEffects: true, agentSync: { ok: false,
    ...(sync ? { items: sync.items } : {}),
    error: error ?? sync!.items.filter(item => item.status === "pending" || item.status === "failed").map(item => `${item.name}：${item.error ?? item.status}`).join("；"),
  } };
}

function validateFoundationInput(input: Readonly<Record<string, unknown>>): void {
  for (const field of ["bookId", "platform", "language", "inspiration", "genreId"] as const) {
    readNonEmptyString(input[field], field);
  }
  readPositiveInteger(input.targetChapters, "targetChapters");
  readChapterWordCount(input.chapterWordCount);
}



/** 意图卡三选一:确认后的书名/简介(confirmedOutputs.intent——review 端点把用户选中
 * 书名写回 intent output.title)——覆盖 input.intentCard,worldview/title_synopsis 用。 */
function withConfirmedIntentTitle(execution: CreationLoopStepExecution): Readonly<Record<string, unknown>> {
  const intentOutput = (execution.confirmedOutputs.intent as { intent?: { title?: unknown; instruction?: unknown } } | undefined)?.intent;
  if (!intentOutput || typeof intentOutput.title !== "string" || !intentOutput.title.trim()) {
    return execution.input;
  }
  const base = (execution.input.intentCard ?? {}) as Record<string, unknown>;
  return {
    ...execution.input,
    intentCard: {
      ...base,
      title: intentOutput.title.trim(),
      ...(typeof intentOutput.instruction === "string" && intentOutput.instruction.trim()
        ? { instruction: intentOutput.instruction.trim() }
        : {}),
    },
  };
}

function readConfirmedWorldview(execution: CreationLoopStepExecution): WorldviewFoundationOutput {
  const output = execution.confirmedOutputs.worldview;
  if (!output) throw new Error("Creation Loop requires confirmed worldview output.");
  return readWorldview(output);
}

function readConfirmedTitleSynopsis(execution: CreationLoopStepExecution): TitleSynopsisFoundationOutput {
  const output = execution.confirmedOutputs.title_synopsis;
  if (!output) throw new Error("Creation Loop requires confirmed title_synopsis output.");
  return readTitleSynopsis(output);
}

function readConfirmedOutline(execution: CreationLoopStepExecution): OutlineFoundationOutput {
  const output = execution.confirmedOutputs.outline;
  if (!output) throw new Error("Creation Loop requires confirmed outline output.");
  return readOutline(output);
}

function readWorldview(value: unknown): WorldviewFoundationOutput {
  const record = readRecord(value, "worldview output");
  const entities = (field: string): ReadonlyArray<WorldEntity> | undefined => {
    if (!Array.isArray(record[field])) return undefined;
    const out = (record[field] as unknown[])
      .map((e): WorldEntity | null => {
        if (typeof e === "string" && e.trim()) return { name: e.trim() };
        if (e && typeof e === "object") {
          const r = e as { name?: unknown; description?: unknown; prototype?: unknown };
          const name = typeof r.name === "string" ? r.name.trim() : "";
          if (!name) return null;
          const prototype = typeof r.prototype === "string" && r.prototype.trim() ? r.prototype.trim() : undefined;
          return {
            name,
            ...(typeof r.description === "string" && r.description.trim() ? { description: r.description.trim() } : {}),
            ...(prototype ? { prototype } : {}),
          };
        }
        return null;
      })
      .filter((e): e is WorldEntity => e !== null);
    return out.length > 0 ? out : undefined;
  };
  const stringField = (field: string): string | undefined =>
    typeof record[field] === "string" && record[field].trim() ? record[field] as string : undefined;
  return {
    ...record,
    ...(Array.isArray(record.roles) ? {roles:record.roles} : {}),
    ...(record.realmLadder !== undefined ? { realmLadder: record.realmLadder } : {}),
    storyFrame: readNonEmptyString(record.storyFrame, "worldview.storyFrame"),
    bookRules: readNonEmptyString(record.bookRules, "worldview.bookRules"),
    // D 合并继承:必须保留 titleSynopsis——title_synopsis 步骤据此跳过二次生成。
    ...(record.titleSynopsis !== undefined && record.titleSynopsis !== null
      ? { titleSynopsis: readTitleSynopsis(record.titleSynopsis) }
      : {}),
    // 本体初始 9 要素:结构化实体(主角/反派/盟友/势力/地点/物品)——统一智能体落卡底座。
    ...(stringField("worldSettings") ? { worldSettings: stringField("worldSettings") } : {}),
    ...(stringField("powerSystem") ? { powerSystem: stringField("powerSystem") } : {}),
    ...(stringField("coreConflict") ? { coreConflict: stringField("coreConflict") } : {}),
    ...(stringField("protagonist") ? { protagonist: stringField("protagonist") } : {}),
    ...(stringField("antagonist") ? { antagonist: stringField("antagonist") } : {}),
    ...(entities("allies") ? { allies: entities("allies") } : {}),
    ...(entities("factions") ? { factions: entities("factions") } : {}),
    ...(entities("locations") ? { locations: entities("locations") } : {}),
    ...(entities("artifacts") ? { artifacts: entities("artifacts") } : {}),
  };
}

function readTitleSynopsis(value: unknown): TitleSynopsisFoundationOutput {
  const record = readRecord(value, "title_synopsis output");
  const candidatesRaw = Array.isArray(record.candidates)
    ? record.candidates as ReadonlyArray<Readonly<Record<string, unknown>>>
    : [];
  const candidates = candidatesRaw.map((candidate, index) => ({
    title: readNonEmptyString(candidate.title, `title_synopsis.candidates[${index}].title`),
    reason: readNonEmptyString(candidate.reason, `title_synopsis.candidates[${index}].reason`),
    corePromise: readNonEmptyString(candidate.corePromise, `title_synopsis.candidates[${index}].corePromise`),
  }));
  const title = readNonEmptyString(record.title ?? record.selectedTitle ?? record.selected_title, "title_synopsis.title");
  const selectedTitle = readNonEmptyString(
    record.selectedTitle ?? record.selected_title ?? title,
    "title_synopsis.selectedTitle",
  );
  return {
    ...record,
    ...(Array.isArray(record.roles) ? { roles: readFoundationRoles(record.roles) } : {}),
    candidates: candidates.length > 0 ? candidates : [{ title, reason: "推荐", corePromise: "推荐书名" }],
    title: selectedTitle,
    synopsis: readNonEmptyString(record.synopsis, "title_synopsis.synopsis"),
  };
}

/** Normalize only returned facts; a named partial card is still useful and never needs a paid fill. */
export function readFoundationRoles(value: unknown): FoundationRole[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(role => {
    if (!role || typeof role !== "object" || Array.isArray(role)) return [];
    const record = role as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (!name) return [];
    const content = typeof record.content === "string" && record.content.trim() ? record.content : [
      `# ${name}`,
      ...Object.entries(record).filter(([key, fact]) => !["name", "content", "uid", "agent_uid", "tier"].includes(key) && fact !== undefined && fact !== "")
        .map(([key, fact]) => `- ${key}：${typeof fact === "string" ? fact : JSON.stringify(fact)}`),
    ].join("\n");
    return [{ ...record, name, tier: record.tier === "major" ? "major" as const : "minor" as const, content }];
  });
}

function readOutline(value: unknown): OutlineFoundationOutput {
  const record = readRecord(value, "outline output");
  const bigCyclesRaw = Array.isArray(record.bigCycles)
    ? record.bigCycles as ReadonlyArray<Record<string, unknown>>
    : undefined;
  const bigCycles = bigCyclesRaw
    ?.map((entry, index) => {
      const title = typeof entry.title === "string" ? entry.title : "";
      const chapterRange = typeof entry.chapterRange === "string" ? entry.chapterRange : "";
      const goal = typeof entry.goal === "string" ? entry.goal : "";
      // id 必填:LLM 未给时按序号派生,保证 OutlineVolumeEntry.id 类型满足。
      const id = typeof entry.id === "string" && entry.id.trim() ? entry.id : `cycle-${index + 1}`;
      const volume = entry.volume && typeof entry.volume === "object"
        ? entry.volume as Record<string, unknown>
        : undefined;
      return {
        ...entry,
        id,
        title,
        chapterRange,
        goal,
        ...(volume && typeof volume.name === "string" && volume.name
          ? {
              volume: {
                name: volume.name,
                ...(typeof volume.region === "string" ? { region: volume.region } : {}),
                ...(typeof volume.factions === "string" ? { factions: volume.factions } : {}),
                ...(typeof volume.constraints === "string" ? { constraints: volume.constraints } : {}),
              },
            }
          : {}),
      };
    })
    .filter((entry) => entry.title && entry.chapterRange);
  // 大纲实体(人物/势力/组织)——统一智能体落卡底座(此前被丢弃,步骤产不出智能体种子)。
  const entitiesRaw = Array.isArray(record.entities)
    ? record.entities as ReadonlyArray<unknown>
    : [];
  const entities = entitiesRaw
    .map((e) => {
      if (!e || typeof e !== "object") return null;
      const r = e as Readonly<Record<string, unknown>>;
      const name = typeof r.name === "string" ? r.name.trim() : "";
      if (!name) return null;
      return {
        name,
        ...(typeof r.type === "string" && r.type.trim() ? { type: r.type.trim() } : {}),
        ...(typeof r.description === "string" && r.description.trim() ? { description: r.description.trim() } : {}),
      };
    })
    .filter((e): e is { name: string; type?: string; description?: string } => e !== null);
  // 完整智能体(智能体档案)——大纲确认后紧接着生成。模型可能把单个 role 放顶层而非 roles 数组。
  const rawRoles = Array.isArray(record.roles)
    ? record.roles as ReadonlyArray<unknown>
    : (typeof record.tier === "string" || typeof record.name === "string")
      ? [record]
      : [];
  const roles = readFoundationRoles(rawRoles);
  return {
    ...record,
    volumeMap: readNonEmptyString(record.volumeMap, "outline.volumeMap"),
    pendingHooks: readNonEmptyString(record.pendingHooks, "outline.pendingHooks"),
    ...(bigCycles && bigCycles.length > 0 ? { bigCycles } : {}),
    ...(entities.length > 0 ? { entities } : {}),
    ...(roles.length > 0 ? { roles } : {}),
  };
}


function readRecord(value: unknown, name: string): Readonly<Record<string, unknown>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Creation Loop ${name} must be an object.`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function readNonEmptyString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Creation Loop ${name} must be a non-empty string.`);
  }
  return value;
}

function readPositiveInteger(value: unknown, name: string): number {
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new Error(`Creation Loop ${name} must be a positive integer.`);
  }
  return value as number;
}

function readChapterWordCount(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1_000) {
    throw new Error("Creation Loop chapterWordCount must be an integer of at least 1000.");
  }
  return value as number;
}

export interface FoundationAuditIssue {
  readonly rule: string;
  readonly severity: "info" | "warn";
  readonly message: string;
}

/**
 * 审校师(foundation 子 Loop):规则化轻量审校(非 LLM,快而稳)。
 * 不阻塞确认,只产出报告供作者参考。检测:
 * - worldview:故事框架是否含力量边界/代价(总纲:每项强力能力必须有边界、代价)
 * - title_synopsis:简介是否承载书名承诺(点击承诺 vs 阅读承诺)
 * - character:智能体是否有 tier(档案完整性)
 */
export function auditFoundationOutput(
  stage: "worldview" | "title_synopsis" | "outline",
  output: Readonly<Record<string, unknown>>,
): ReadonlyArray<FoundationAuditIssue> {
  const issues: FoundationAuditIssue[] = [];
  if (stage === "worldview") {
    const storyFrame = typeof output.storyFrame === "string" ? output.storyFrame : "";
    const bookRules = typeof output.bookRules === "string" ? output.bookRules : "";
    const all = `${storyFrame}\n${bookRules}`;
    const hasBoundary = /代价|消耗|反噬|限制|上限|不可|只能|副作用|牺牲/iu.test(all);
    if (!hasBoundary) {
      issues.push({
        rule: "力量边界/代价",
        severity: "warn",
        message: "世界观未明确力量体系的代价或边界(总纲:每项强力能力必须有边界、代价或对抗方式)。",
      });
    }
    if (!storyFrame.trim() || !bookRules.trim()) {
      issues.push({
        rule: "完整性",
        severity: "warn",
        message: "世界观输出缺少 storyFrame 或 bookRules。",
      });
    }
  } else if (stage === "title_synopsis") {
    const title = typeof output.title === "string" ? output.title : "";
    const synopsis = typeof output.synopsis === "string" ? output.synopsis : "";
    if (title.trim() && synopsis.trim() && !synopsis.includes(title.trim().slice(0, 2))) {
      issues.push({
        rule: "承诺一致",
        severity: "info",
        message: `简介未显式呼应书名「${title}」的核心承诺(书名=点击承诺,简介=阅读承诺)。`,
      });
    }
  }
  return issues;
}
