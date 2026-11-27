/**
 * 创作编排流水线 — 从灵感一键走到天衍仿真产物。
 *
 * 对齐 miroshark:ontology → graph build → create simulation → prepare → run。
 * 产出 { ontology, graphId, simulationId, simDir, trajectory } 供七步编排消费。
 * 本体 = 建图 schema + 每步 skill 提示词底座(需求 §2 A+B)。
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LlmGateway } from "./llm/gateway.js";
import type { GraphBuilderService } from "./graph-builder.js";
import type { SimulationManagerService } from "./simulation-manager.js";
import type { WonderwallService } from "../wonderwall/wonderwall.service.js";
import { generateCyclePlan, validateCyclePlan, type CycleLlmClient } from "../wonderwall/novel/plot-loop.js";
import { digestSimulation, speechesFromActions, readWorldConsensus, recordSimulationMemory, renderAgentMemoryDigest, digestFromCard, getBookPersistence, renderSimulationPersona, simulationDialogueGuidance, SimulationDisabledError } from "@skoob/core";
import { listBookCast } from "@skoob/core/db";
import { TIANYAN_ROUNDS, STAGE_PLATFORMS, STAGE_ROUNDS } from "../rounds-config.js";
import type { RecsysWeights } from "../wonderwall/platform/recsys/recsys.utils.js";
import type { AlgorithmConfigFile } from "./algorithm-config.js";
import { effectiveAlgorithmConfig, simulationEnabled } from "./algorithm-config.js";

/** 流水线依赖的引擎子集(避免循环引用 engine.ts)。 */
export interface PipelineEngine {
  readonly llm: LlmGateway;
  readonly graphBuilder: GraphBuilderService;
  readonly simulationManager: SimulationManagerService;
  readonly wonderwall: WonderwallService;
}
import type { NovelOntology } from "../wonderwall/novel/ontology.js";
import type { GeneratedOntology } from "./ontology-generator.js";
import { createOntologyGenerator } from "./ontology-generator.js";
import { buildSimulationGuidance } from "./simulation-guidance.js";

export interface InitialPipelineInput {
  readonly language?: "zh" | "en";
  /** 灵感/世界观描述(建图素材)。 */
  seedText: string;
  /** 仿真需求(用户指令)。 */
  requirement: string;
  graphName?: string;
  /** 已有图谱(意图卡确认时已建 + Book 根节点)——推演复用,不新建。 */
  existingGraphId?: string;
  /** 流派 id(读流派库设定——境界体系/组织称谓/修炼规则注入派生,不写死模板)。 */
  genreId?: string;
  /** 书 ID(图谱 graphId/Book 节点归属)。 */
  bookId?: string;
  /** 图谱 ID(建书路径的图谱——正文仿真写图谱/卷计划读智能体)。 */
  tianyanGraphId?: string;
  /** 初始仿真轮数。 */
  rounds?: number;
  platforms?: string[];
  simulationId?: string;
  enableTwitter?: boolean;
  enableReddit?: boolean;
  /** 阶段进度回调(前端展示流水线进行中,避免”卡死”错觉)。 */
  onStage?: (stage: { readonly stage: string; readonly graphId?: string }) => void;
  /** simDir 就绪回调:仿真目录创建后立即触发(server 提前持久化到书——
   * 避免后续步骤(如 autoReview 批量推进的 outline)发现 simDir 缺失又补跑
   * 一条流水线,造成并行重复建图/画像)。 */
  onSimDirReady?: (simDir: string) => void;
  /** 按批回调:每批画像(并行生成的一组)完成后触发一次(生成一批推一批)。 */
  onProfileBatch?: (batch: ReadonlyArray<unknown>) => void;
  /** P0-9:剧情方向(用户选定,如 热血升级流;推演/大纲按此)。 */
  direction?: string;
  /** 核心主角名单(群像文多主角声明)——分类器优先归主角型,权重按声明。 */
  coreProtagonists?: ReadonlyArray<{ name: string; weight: number }>;
  /** 行为参数覆盖(用户在③配置页编辑的 agent_overrides.json):按名字合并,优先级最高。 */
  behaviorOverrides?: ReadonlyArray<Record<string, unknown>>;
  /** 算法配置(③编辑的 algorithm_configs.json):平台推荐权重 + 金融修炼算法。 */
  algorithmConfig?: AlgorithmConfigFile;
  /** 初始激活编排(④编辑的 activation.md):初始帖/热点/方向/灵感。 */
  activationConfig?: {
    narrativeGuidance: string;
    narrativeDirection: string;
    hotTopics: ReadonlyArray<string>;
    activationPosts: ReadonlyArray<{ author: string; content: string }>;
  };
  /**
   * 天王模板(二创):templateIds 解析结果。
   * 一级(新书)智能体始终重新生成;二级(母本)智能体 sequel/穿书直接出场,
   * remold/mixed/fresh 仅作参考(新世界没有原角色)。
   */
  templateConfig?: {
    mode: string | null;
    templates: ReadonlyArray<{
      skillId: string;
      title: string;
      secondaryAgents: ReadonlyArray<{ name: string; persona: string; isProtagonist: boolean }>;
      worldview: string;
    }>;
  };
  /** 每轮舆情行为回调(实时推给用户——推演过程可见,不黑盒)。 */
  onRoundAction?: (round: number, actions: ReadonlyArray<Record<string, unknown>>) => void;
}

export interface InitialPipelineResult {
  ontology: GeneratedOntology;
  novelOntology: NovelOntology;
  graphId: string;
  simulationId: string;
  /** <runsRoot>/<simulationId>,含 trajectory.json。 */
  simDir: string;
  trajectory: Record<string, unknown>;
  /**
   * 本轮生成的**完整**智能体档案（14 字段全量，twitter format）。
   *
   * trajectory.agent_configs 只是仿真投影（agent_id/name/description/user_char…），
   * appearance/goal/conflict/abilities/relationships/growth 不在里面。调用方要落
   * 档案（agent_cards / 图谱）必须读这里，读 agent_configs 会丢掉 8 个字段——
   * 那正是「智能体全是半成品」的来源。
   */
  profiles: ReadonlyArray<Record<string, unknown>>;
}

/** 行为参数 key(配置页可编辑项)。 */
export const AGENT_BEHAVIOR_KEYS = [
  "activity_level", "posts_per_hour", "comments_per_hour",
  "response_delay_min", "response_delay_max", "sentiment_bias",
  "stance", "influence_weight", "plot_participation",
] as const;

/** 按名字合并行为参数覆盖(优先级最高,覆盖 LLM/规则生成值)。 */
export function mergeAgentBehaviorOverrides(
  agentConfigs: Array<Record<string, unknown>>,
  overrides: ReadonlyArray<Record<string, unknown>>,
): void {
  if (overrides.length === 0) return;
  for (const ac of agentConfigs) {
    const name = String(ac.name ?? "");
    if (!name) continue;
    const ov = overrides.find((o) => String(o.name ?? "") === name);
    if (!ov) continue;
    for (const key of AGENT_BEHAVIOR_KEYS) {
      if (ov[key] !== undefined) ac[key] = ov[key];
    }
  }
}

export interface CreationPipelineService {
  runInitialPipeline(input: InitialPipelineInput): Promise<InitialPipelineResult>;
  /** 世界观/大纲/角色产出后增强图谱(NER 合并新实体)。 */
  enhanceGraph(input: {
    graphId: string;
    text: string;
    ontology?: NovelOntology;
  }): Promise<void>;
  /**
   * chapter_plan 步骤前置推演:用 plot-loop 生成下一循环卷并落盘
   * <simDir>/cycle_plan.json,供六师规划师消费(改造 3)。
   * 大纲上下文缺失/生成失败时返回 false(调用方降级为规划师直出)。
   */
  planCycle(input: {
    simDir: string;
    outlineContext: string;
    activeChapterNum: number;
    /** 图谱 ID(卷计划仿真从图谱读智能体——Entity 节点 = 智能体数据)。 */
    tianyanGraphId?: string;
    /** 书 ID(卷计划读书内源文件:世界观/大纲/卷纲)。 */
    bookId?: string;
  }): Promise<{ ok: boolean; message?: string }>;
}

export function createCreationPipeline(options: {
  engine: PipelineEngine;
  /** 天衍产物归档目录。 */
  runsRoot: string;
}): CreationPipelineService {
  const { engine, runsRoot } = options;
  const ontologyGenerator = createOntologyGenerator(engine.llm);

  return {
    async runInitialPipeline(input: InitialPipelineInput): Promise<InitialPipelineResult> {
      const {
        seedText,
        requirement,
        rounds = 2,
        platforms = ["twitter"],
        enableTwitter = true,
        enableReddit = true,
        onStage,
        language,
        direction,
        onRoundAction,
      } = input;

      // 1. 本体生成(LLM 从灵感)
      onStage?.({ stage: "ontology" });
      const ontology = await ontologyGenerator.generate({
        requirement,
        text: seedText,
      });
      const novelOntology = ontologyGenerator.toNovelOntology(ontology);

      // 2. 建图谱(意图卡确认时已建图 + Book 根节点 → 复用;否则新建)
      onStage?.({ stage: "graph" });
      const graphId = input.existingGraphId
        ?? await engine.graphBuilder.createGraph(input.graphName ?? `novel-${input.bookId ?? Date.now()}`, {
          ...(input.bookId ? { graphId: input.bookId, bookId: input.bookId } : {}),
        });
      console.log(`[tianyan] graph: ${input.existingGraphId ? "reuse" : "created"} ${graphId}, setOntology...`);
      await engine.graphBuilder.setOntology(graphId, novelOntology as never);
      console.log(`[tianyan] graph: ontology set, addText...`);
      await engine.graphBuilder.addText(graphId, seedText);
      console.log(`[tianyan] graph: text added, graph-done`);
      // 建图完成即回传 graphId,前端可先展示图谱种子(不等仿真)。
      onStage?.({ stage: "graph-done", graphId });

      // 3. 创建仿真 + 准备(实体→profiles→config)
      onStage?.({ stage: "prepare" });
      const simulationId = input.simulationId ?? `sim_${Math.random().toString(36).slice(2, 10)}`;
      const simDir = join(runsRoot, simulationId);
      mkdirSync(simDir, { recursive: true });
      // simDir 提前回调:创建即通知(不等流水线完成——后续步骤可复用,不补跑)。
      input.onSimDirReady?.(simDir);

      // 流派设定抽取:境界体系/组织称谓/修炼规则——派生智能体时注入
      // (修仙→筑基/金丹,高武→一阶/十阶;帮派→帮主,宗门→宗主——按设定走)。
      let genreContext = "";
      if (input.genreId) {
        try {
          const genre = await engine.graphBuilder.loadGenre(input.genreId);
          if (genre?.content) genreContext = genre.content.slice(0, 1500);
        } catch {
          // 流派读取失败不影响派生(无上下文时 LLM 按实体名推断)。
        }
      }
      const state = engine.simulationManager.createSimulation(
        "project-novel",
        graphId,
        enableTwitter,
        enableReddit,
        false,
        1,
        simulationId,
      );
      await engine.simulationManager.prepareSimulation(
        simulationId,
        requirement,
        seedText,
        undefined,
        true,
        undefined,
        // 角色画像并发:15 会触发 agnes 限流(429),降到 5 平衡速度与稳定性。
        5,
        // 核心主角名单:分类器优先归主角型(群像文多主角)。
        input.coreProtagonists,
        // 国际化:智能体生成语言跟随书/项目。
        language,
        // 流派设定(派生智能体的称谓/境界体系参考)。
        genreContext,
        // 初始流水线(rounds=0)关派生:只对 NER 直接实体画像,不派生出幻觉成员
        // (结构化实体由世界观/大纲经 upsertAgents 合二为一)。
        false,
        // 按批回调:每批画像完成后通知(一次生成多少推多少)。
        input.onProfileBatch,
      );

      // 4. 读 agent configs(从 profiles 构造 run 输入)
      onStage?.({ stage: "agents" });
      const profiles = engine.simulationManager.getProfiles(simulationId, "twitter");
      // 题材策略包基线:言情类流派给舆情智能体自动带题材话术(吃瓜/站队/护短口吻),
      // 其余流派零开销。仿真话术跟 user_char 走配置,引擎侧零改动。
      const romanceSimulationHint = simulationDialogueGuidance(input.genreId);
      // 一套标准两种投影:仿真配置是完整档案的投影,不是另一份数据。
      // user_char 由 persona + 目标/冲突/能力/关系一起渲染——以前只喂 persona
      // (常常就「主角」两个字),智能体在 72 轮推演里没有动机,发帖全是空话。
      let agentConfigs: Array<Record<string, unknown>> = profiles.map((p, idx) => ({
        agent_id: Number((p as Record<string, unknown>).user_id ?? idx),
        name: (p as Record<string, unknown>).name ?? `Agent_${idx}`,
        username: (p as Record<string, unknown>).username ?? `agent_${idx}`,
        description: (p as Record<string, unknown>).bio ?? "",
        user_char: [
          renderSimulationPersona(p as {
            persona?: string; goal?: string; conflict?: string;
            abilities?: string; relationships?: string;
          }),
          romanceSimulationHint,
        ].filter(Boolean).join("\n\n"),
        // 智能体类型 + 参与度权重(分类器产出):随配置传给仿真,③ 卡片展示 + 权重驱动行为。
        agent_type: (p as Record<string, unknown>).agent_type ?? "",
        plot_participation: (p as Record<string, unknown>).plot_participation ?? 50,
      }));
      // 合并 simulation_config.json 的 AgentActivityConfig(活动 + 金融修炼参数):
      // config-generator 生成 financial_style/initial_funds/leverage_limit/…,
      // 不合并则 wonderwall 拿不到金融字段,气运市场全按默认 speculator 跑。
      try {
        const configPath = join(simDir, "simulation_config.json");
        if (existsSync(configPath)) {
          const cfg = JSON.parse(readFileSync(configPath, "utf-8")) as { agent_configs?: Array<Record<string, unknown>> };
          const cfgList = Array.isArray(cfg.agent_configs) ? cfg.agent_configs : [];
          if (cfgList.length > 0) {
            const FINANCIAL_KEYS = ["financial_style", "initial_funds", "leverage_limit", "drain_tendency", "spend_power", "market_bias", "market_maker_budget", "posts_per_hour", "influence_weight", "activity_level", "sentiment_bias", "stance"] as const;
            for (const ac of agentConfigs) {
              const match = cfgList.find((c) =>
                c.agent_id === ac.agent_id
                || c.entity_name === ac.name
                || c.name === ac.name,
              );
              if (!match) continue;
              for (const key of FINANCIAL_KEYS) {
                if (match[key] !== undefined) ac[key] = match[key];
              }
            }
          }
        }
      } catch {
        // 配置缺失不阻塞仿真(agentConfigs 仍含画像字段)。
      }

      // 用户在③配置页编辑的行为参数覆盖(agent_overrides.json):按名字合并,优先级最高。
      if (input.behaviorOverrides?.length) {
        mergeAgentBehaviorOverrides(agentConfigs, input.behaviorOverrides);
      }

      // 二创:二级(母本)智能体——sequel/穿书模式原角色直接出场(新书主体之外的原作角色)。
      // remold/mixed/fresh 不注入:新世界没有原角色,母本仅作参考(见母本设定注入)。
      if (input.templateConfig?.mode === "sequel-policy") {
        const existingNames = new Set(agentConfigs.map((a) => String(a.name ?? "")));
        let secondaryId = 1000;
        for (const t of input.templateConfig.templates) {
          for (const sa of t.secondaryAgents) {
            if (!sa.name || existingNames.has(sa.name)) continue;
            existingNames.add(sa.name);
            agentConfigs.push({
              agent_id: secondaryId++,
              name: sa.name,
              username: `secondary_${secondaryId}`,
              description: `母本《${t.title}》原作角色(二级引用)`,
              user_char: sa.persona || `来自《${t.title}》的原作角色`,
              agent_type: sa.isProtagonist ? "protagonist" : "supporting",
              plot_participation: sa.isProtagonist ? 40 : 25,
              tier: "secondary",
              template_source: t.title,
            });
          }
        }
      }

      // 5. 跑仿真
      onStage?.({ stage: "simulate" });
      // P0-8:生成《仿真世界指导》(世界规则/基调/实体类型)注入 agent system message,
      // 舆情演化不偏离设定;并落盘 simDir/world-guidance.md 供后续消费。
      const simulationGuidance = buildSimulationGuidance({ ontology, requirement, ...(direction ? { direction } : {}) });
      // 二创:母本设定参考(所有引用模式都注入——魔改也参考原设定再偏移)。
      // 拼接到仿真指导末尾,agent 讨论不脱离母本世界观。
      let templateGuidanceBlock = "";
      if (input.templateConfig?.templates.length) {
        const blocks = input.templateConfig.templates
          .map((t) => {
            const lines = [`### 母本参考《${t.title}》(二创引用)`, t.worldview || t.title];
            if (t.secondaryAgents.length > 0) {
              lines.push(`原作角色:${t.secondaryAgents.map((a) => a.name).join("、")}`);
            }
            return lines.join("\n");
          });
        templateGuidanceBlock = `\n\n# 母本世界观参考(二创)\n${blocks.join("\n\n")}`;
      }
      const precedent = input.bookId ? await readWorldConsensus(input.bookId) : "";
      const effectiveGuidance = [simulationGuidance + templateGuidanceBlock, precedent].filter(Boolean).join("\n\n");
      try {
        mkdirSync(simDir, { recursive: true });
        writeFileSync(join(simDir, "world-guidance.md"), effectiveGuidance + "\n", "utf-8");
      } catch {
        // 落盘失败不阻塞仿真。
      }
      const result = await engine.wonderwall.runSimulation({
        simulationId,
        simulationDir: simDir,
        ...(input.bookId ? { bookId: input.bookId } : {}),
        agentConfigs: agentConfigs.length > 0 ? agentConfigs : [
          { agent_id: 0, name: "主角", username: "hero", description: "主角", user_char: "主角" },
        ],
        simulationRequirement: requirement,
        materialContext: { stage: 'worldview' },
        simulationGuidance: effectiveGuidance,
        platforms,
        roundsPerPlatform: rounds,
        // 图谱闭环(基础仿真):每轮动作沉淀为图谱记忆(SimEvent/关系/记忆点)。
        ...(graphId ? {
          graphRecorder: async (input: {
            graphId: string; agentName: string; actionType: string; content?: string;
            targets?: ReadonlyArray<string>; round: number;
          }): Promise<void> => {
            try {
              await engine.graphBuilder.recordAgentActivity(input);
              if (input.content?.trim() || input.targets?.length) {
                const memoryPoint = input.content?.trim()
                  ? `R${String(input.round)} ${input.actionType}: ${String(input.content).slice(0, 120)}`
                  : `R${String(input.round)} 与 ${input.targets?.join("、") ?? ""} 互动(${input.actionType})`;
                await engine.graphBuilder.appendAgentMemory(input.graphId, {
                  name: input.agentName,
                  memory: memoryPoint,
                }).catch(() => undefined);
              }
            } catch {
              // 图谱写入失败不影响仿真。
            }
          },
        } : {}),
        // 算法配置(页面③编辑):金融修炼算法 + 平台推荐权重覆盖。
        ...(input.algorithmConfig?.market ? { marketConfig: input.algorithmConfig.market } : {}),
        ...(input.algorithmConfig?.platforms.length
          ? {
              platformWeights: Object.fromEntries(
                input.algorithmConfig.platforms.map((p) => [p.name, p as RecsysWeights]),
              ),
            }
          : {}),
        // 初始激活编排(④编辑):初始帖/热点/方向/灵感注入仿真。
        ...(input.activationConfig
          ? {
              activation: {
                initialPosts: input.activationConfig.activationPosts
                  .filter((p) => p.author.trim() || p.content.trim())
                  .map((p) => ({ author: p.author.trim(), content: p.content.trim() })),
                hotTopics: input.activationConfig.hotTopics,
                narrativeDirection: input.activationConfig.narrativeDirection || undefined,
                narrativeGuidance: input.activationConfig.narrativeGuidance || undefined,
              },
            }
          : {}),
        ...(onRoundAction ? { onRoundActions: onRoundAction } : {}),
      }).catch((error: unknown) => {
        if (!(error instanceof SimulationDisabledError)) throw error;
        return { success: true, message: error.message, skipped: true };
      });
      if (!result.success) {
        throw new Error(`Simulation failed: ${result.message}`);
      }

      const trajectoryPath = join(simDir, "trajectory.json");
      const trajectory = "skipped" in result ? {} : JSON.parse(readFileSync(trajectoryPath, "utf-8")) as Record<string, unknown>;
      if (input.bookId && !("skipped" in result)) {
        void recordSimulationMemory({ bookId: input.bookId, runId: simulationId, stage: "simulation", trajectory, llm: engine.llm })
          .catch(error => console.warn(`[agent-memory] ${simulationId} 沉淀失败：${String(error)}`));
      }

      return { ontology, novelOntology, graphId, simulationId, simDir, trajectory, profiles };
    },

    async enhanceGraph(input: {
      graphId: string;
      text: string;
      ontology?: NovelOntology;
    }): Promise<void> {
      // 重新设置本体(可能已扩展)+ NER 合并新实体。
      // ontology 缺省时从图读回当前本体(避免调用方保存创建时快照)。
      const ontology = input.ontology ?? await engine.graphBuilder.getOntology(input.graphId) as unknown as NovelOntology | null;
      if (ontology) {
        await engine.graphBuilder.setOntology(input.graphId, ontology as never);
      }
      await engine.graphBuilder.addText(input.graphId, input.text);
    },

    async planCycle(input: {
      simDir: string;
      outlineContext: string;
      /** 所属书(读书内源文件参考)。 */
      bookId?: string;
      activeChapterNum: number;
      /** 全书目标章数;不足 10 时按短篇/末轮规划一个短循环。 */
      targetChapters?: number;
      /** 作者驳回意见:据此重规划当前卷(修订师在卷与循环子 Loop 出场)。 */
      reviewFeedback?: string;
      /** 图谱 ID(卷计划仿真从图谱读智能体——Entity 节点 = 智能体数据)。 */
      tianyanGraphId?: string;
    }): Promise<{ ok: boolean; message?: string }> {
      const outlineContext = input.outlineContext.trim();
      if (!outlineContext) {
        return { ok: false, message: "outline context empty; planner falls back to direct planning" };
      }
      // P3 卷前增量仿真:书内智能体 + 书内本体 → wonderwall 12 轮推演当前卷方向,
      // 产物摘要并入卷计划参考(大纲底座:推演沿完整本体推进)。失败降级为纯 LLM 卷计划。
      let cycleSimSummary = "";
      try {
        if (input.bookId && input.simDir) {
          // 按书 id 从书稿真相源读（以前从 /tmp 的 simDir 反推路径，永远读不到，仿真拿不到大纲指引）。
          const bookId = input.bookId;
          const precedent = await readWorldConsensus(bookId);
          const rememberedCast = new Map((await listBookCast(bookId).catch(() => [])).map(record => [record.name, record]));
          const guidance = (await Promise.all(["story/outline/story_frame.md", "story/outline/volume_map.md", "story/outline/cycle_plan.md"]
            .map((relPath) => getBookPersistence().readFile(bookId, relPath).catch(() => null))))
            .map((text) => text ?? "")
            .filter((s) => s.trim())
            .join("\n\n")
            .slice(0, 4000);
          // 仿真智能体从图谱读(对齐 MiroFish——Entity 节点 = 智能体数据)——不再读 agent_cards 文件。
          const graphNodes = await engine.graphBuilder.getGraphData(input.tianyanGraphId ?? "").catch(() => null);
          const graphAgents = (graphNodes?.nodes as ReadonlyArray<Record<string, unknown>> | undefined) ?? [];
          const personaNodes = graphAgents
            .map((n) => {
              const props = (n.properties as Record<string, unknown> | undefined)
                ?? (typeof (n as { properties?: unknown }).properties === "function"
                  ? ((n as unknown as { properties: () => Record<string, unknown> }).properties())
                  : n);
              return props as Record<string, unknown>;
            })
            .filter((n) => String(n.persona ?? "") || String(n.bio ?? ""));
          if (personaNodes.length > 0) {
              const agentConfigs = personaNodes.map((node, index) => ({
                agent_id: index,
                name: String(node.name ?? `Agent_${index}`),
                username: `agent_${index}`,
                description: String(node.bio ?? ""),
                user_char: String(node.persona ?? ""),
                memory_digest: renderAgentMemoryDigest(digestFromCard(rememberedCast.get(String(node.name ?? "")) ?? node)),
                agent_type: String(node.tier ?? ""),
                plot_participation: 50,
                activity_level: 0.5,
                posts_per_hour: 1,
                stance: "neutral",
                influence_weight: 1,
              }));
              const cycleSimDir = join(input.simDir, "cycle-sim");
              // 卷前增量仿真配置(平台/轮次/开关,配置化):书级 algorithm_configs.json
              // stages 覆盖,缺省回退 STAGE_PLATFORMS.volume / STAGE_ROUNDS.volume。
              let cyclePlatform: string = STAGE_PLATFORMS.volume;
              let cycleRounds: number = STAGE_ROUNDS.volume;
              let cycleEnabled = true;
              try {
                {
                  // 按书 id 从书稿真相源读（以前从 simDir 反推项目根：线上 simDir 在 /tmp，路径永远不对，书级配置从未生效）。
                  const algoRaw = input.bookId
                    ? await getBookPersistence().readFile(input.bookId, "story/tianyan/algorithm_configs.json").catch(() => null)
                    : null;
                  // 书级覆盖平台级（后台仿真配置），都没有时用默认值。
                  const config = effectiveAlgorithmConfig(algoRaw);
                  const entry = config?.stages?.find((s) => s.stage === "volume");
                  if (entry?.platform) cyclePlatform = entry.platform;
                  if (Number.isInteger(entry?.rounds) && (entry?.rounds ?? 0) >= 0) cycleRounds = entry!.rounds!;
                  cycleEnabled = simulationEnabled(config, "volume");
                }
              } catch {
                // 配置读取失败用默认。
              }
              const cycleRunId = `cycle_${Date.now()}`;
              const result = await engine.wonderwall.runSimulation({
                simulationId: cycleRunId,
                simulationDir: cycleSimDir,
                ...(input.bookId ? { bookId: input.bookId } : {}),
                agentConfigs,
                simulationRequirement: outlineContext.slice(0, 800),
                materialContext: { stage: 'chapter_plan', chapter: input.activeChapterNum },
                ...((guidance.trim() || precedent) ? { simulationGuidance: [guidance.trim().slice(0, 3000), precedent].filter(Boolean).join("\n\n") } : {}),
                platforms: [cyclePlatform],
                roundsPerPlatform: cycleEnabled ? cycleRounds : 0,
                // 图谱闭环(卷前增量仿真):对话流沉淀为图谱记忆。
                ...(input.tianyanGraphId ? {
                  graphRecorder: async (input2: {
                    graphId: string; agentName: string; actionType: string; content?: string;
                    targets?: ReadonlyArray<string>; round: number;
                  }): Promise<void> => {
                    try {
                      await engine.graphBuilder.recordAgentActivity(input2);
                      if (input2.content?.trim() || input2.targets?.length) {
                        const memoryPoint = input2.content?.trim()
                          ? `R${String(input2.round)} ${input2.actionType}: ${String(input2.content).slice(0, 120)}`
                          : `R${String(input2.round)} 与 ${input2.targets?.join("、") ?? ""} 互动(${input2.actionType})`;
                        await engine.graphBuilder.appendAgentMemory(input2.graphId, {
                          name: input2.agentName,
                          memory: memoryPoint,
                        }).catch(() => undefined);
                      }
                    } catch {
                      // 图谱写入失败不影响仿真。
                    }
                  },
                } : {}),
              });
              if (result.success) {
                const trajPath = join(cycleSimDir, "trajectory.json");
                if (existsSync(trajPath)) {
                  const traj = JSON.parse(readFileSync(trajPath, "utf-8")) as {
                    actions?: ReadonlyArray<Record<string, unknown>>;
                    turning_points?: ReadonlyArray<Record<string, unknown>>;
                  };
                  // 统一出口：全量发言分批提炼成推演精华（不再只取前 10 条 × 60 字）。
                  void recordSimulationMemory({ bookId, runId: cycleRunId, stage: "cycle", trajectory: traj, llm: engine.llm })
                    .catch(error => console.warn(`[agent-memory] ${cycleRunId} 沉淀失败：${String(error)}`));
                  const speaking = speechesFromActions(traj.actions);
                  cycleSimSummary = (await digestSimulation(speaking, {
                    stage: "cycle",
                    title: `卷前增量仿真(${cycleRounds}轮·推演精华)`,
                    llm: engine.llm,
                  })).markdown;
                }
              }
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[tianyan] cycle simulation skipped: ${message}`);
      }
      const llm: CycleLlmClient = {
        chatJson: async (messages, options) => {
          const result = await engine.llm.chatJson(messages, {
            temperature: options.temperature,
            maxTokens: options.maxTokens,
            responseFormat: { type: "json_object" },
          });
          return result as unknown;
        },
      };
      const shortCycle = Number.isInteger(input.targetChapters)
        ? Math.min(Math.max(input.targetChapters!, 2), 9)
        : undefined;
      const plan = await generateCyclePlan({
        outlineContext: cycleSimSummary ? `${outlineContext}\n\n${cycleSimSummary}` : outlineContext,
        activeChapterNum: input.activeChapterNum,
        llm,
        ...(shortCycle ? { shortCycle } : {}),
        ...(input.reviewFeedback?.trim() ? { reviewFeedback: input.reviewFeedback.trim() } : {}),
      });
      validateCyclePlan(plan, shortCycle ? { allowShortCycle: true } : {});
      mkdirSync(input.simDir, { recursive: true });
      writeFileSync(
        join(input.simDir, "cycle_plan.json"),
        `${JSON.stringify(plan, null, 2)}\n`,
        "utf-8",
      );
      return { ok: true };
    },
  };
}
