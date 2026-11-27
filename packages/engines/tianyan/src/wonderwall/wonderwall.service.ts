import { SimulationCheckpoint, simulationFingerprint } from "./simulation-checkpoint.js";
import { getBookPersistence, SimulationDisabledError } from "@skoob/core";
import { normalizeSimulationMaterial, type SimulationMaterial } from '@skoob/engine-contracts';
import { effectiveAlgorithmConfig, simulationEnabled } from "../services/algorithm-config.js";
import { setObservationContext } from "./observation-context.js";
/**
 * WonderwallService — orchestrates the simulation lifecycle.
 * 从 skoob-tianyan NestJS 版本平移:去 @Injectable,llm 依赖改为 LlmGateway;
 * 按 roadmap 决策 #1/#8 裁剪 Polymarket(金融)与 MCP tools(不迁)。
 */
import * as fs from 'fs';
import * as path from 'path';
import type Database from 'better-sqlite3';
import type { LlmGateway } from '../services/llm/gateway.js';
import { AGENT_TYPE_DEFS } from '../services/agent-type-classifier.js';
import { AgentGraph } from './agent/agent-graph.js';
import { Channel } from './platform/channel.js';
import { RecsysType } from './social_platform/typing.js';
import { WonderwallEnv } from './environment/wonderwall-env.js';
import { ManualAction, LLMAction } from './environment/env-action.js';
import { SocialAgent } from './agent/social-agent.js';
import { SocialAction } from './agent/social-action.js';
import { SocialEnvironment } from './agent/social-environment.js';
import { BasePlatform, BaseEnvironment } from './simulations/base.js';
import { Platform as SocialMediaPlatform } from './social_platform/platform.js';
import { TwitterPromptBuilder, RedditPromptBuilder } from './simulations/social_media/prompts.js';
import { Clock } from './clock/clock.js';
import { RoundMemory } from './scripts/round-memory.js';
import { CrossPlatformLog } from './scripts/cross-platform-digest.js';
import { SimulationLogManager } from './scripts/action-logger.js';
import { BeliefTracker } from './scripts/belief-integration.js';
import { RoundSnapshot, RoundAnalyzer, SimulationTrajectory as EnvSimulationTrajectory, computeCharacterTrajectories, type ConsumedDirectorEvent } from './agent/round-analyzer.js';
import { BeliefState } from './agent/belief-state.js';
import { AgentGuidelines } from './scripts/agent-guidelines.js';
import { CounterfactualLoader } from './scripts/counterfactual-loader.js';
import { SharedBoard, carryOverBoard } from './scripts/shared-board.js';
import { applyTrajectoryArtifacts } from './novel/trajectory-artifacts.js';
import { DirectorEvents, getEventHistory as directorEventsHistory } from './scripts/director-events.js';
import { getPlatformConfig } from './simulations/platform-registry.js';
import type { RecsysWeights } from './platform/recsys/recsys.utils.js';
import {
  createFortuneMarket,
  simulateFinancialRound,
  fortunePrice,
  type FortuneMarketConfig,
  type FortuneMarketState,
  type FortuneAgentBehavior,
} from './simulations/fortune-market.js';
import {
  generateEmergenceCandidates,
  type SocialSimulationState,
  type SocialMetricsSnapshot,
} from './novel/emergence.js';

export interface SimulationRunConfig {
  simulationId: string;
  /** Stable upstream generation input key, excluding retry attempt and model. */
  checkpointKey?: string;
  checkpointBookId?: string;
  signal?: AbortSignal;
  simulationDir: string;
  agentConfigs: Array<Record<string, unknown>>;
  simulationRequirement: string;
  platforms: string[];
  roundsPerPlatform: number;
  seedMarkets?: Array<Record<string, unknown>>;
  /** P0-8:世界运行真相(仿真指导)——注入 agent system message,舆情不偏离设定。 */
  simulationGuidance?: string;
  /** Optional scene/provenance already known by the caller. Never required to run or resume. */
  materialContext?: { scene?: SimulationMaterial['scene']; chapter?: number; stage?: string };
  /** 书 id(注入书内剧情——源文件:世界观/大纲/卷纲 + 章节摘要 + 钩子——按编排进度分层注入)。 */
  bookId?: string;
  /** 智能体关系(图谱边——agentName → 与相关实体的关系)——注入"你与 X: REL"——剧情关系感知。 */
  agentRelations?: Record<string, Array<{ other: string; rel: string }>>;
  /** 图谱写入回调(server 实现——调 graphBuilder.recordAgentActivity——agent 活动写图谱)。 */
  graphRecorder?: (input: {
    graphId: string;
    agentName: string;
    agentUid?: string;
    actionType: string;
    content?: string;
    targets?: ReadonlyArray<string>;
    round: number;
    entityState?: Record<string, unknown>;
    material?: SimulationMaterial;
  }) => Promise<void>;
  /** 图谱注入回调(server 实现——读图谱关系/事件/世界状态——返回注入文本)。 */
  graphReader?: (graphId: string, agentName: string, round: number, agentUid?: string) => Promise<string>;
  /** 每轮行为回调(实时推给用户——舆情推演过程可见,不黑盒)。 */
  onRoundActions?: (round: number, actions: ReadonlyArray<Record<string, unknown>>) => void | Promise<void>;
  /** 共享记忆池恢复:上一轮仿真的世界对话流(book_events 读回)——本轮到轮次继续累积。 */
  readonly initialSharedMemory?: ReadonlyArray<string>;
  /** 金融修炼算法配置(气运市场 AMM 参数块)——缺省用内置默认。 */
  marketConfig?: FortuneMarketConfig;
  /** 平台推荐算法权重覆盖(name → recsysWeights)——页面③编辑的算法配置。 */
  platformWeights?: Record<string, RecsysWeights>;
  /**
   * 初始激活编排(④编排配置)——对照 MiroShark event_config:
   * - initialPosts  种子帖(仿真首轮前由对应 agent 发出,启动舆论)
   * - hotTopics     应趋势话题(注入世界指导,agent 讨论聚焦;预留天魔引擎口子:
   *                 后续可由天魔采集的小说领域话题方向替换/补充)
   * - narrativeDirection 整体故事弧线(覆盖建书方向)
   * - narrativeGuidance  叙事方向指引(用户灵感)
   */
  activation?: {
    initialPosts?: ReadonlyArray<{ posterAgentId?: number; author?: string; content: string }>;
    hotTopics?: ReadonlyArray<string>;
    narrativeDirection?: string;
    narrativeGuidance?: string;
  };
}

interface CommittedSimulation {
  round: number;
  startedAt: string;
  actions: Array<Record<string, unknown>>;
  sharedConversation: string[];
  memory: ReturnType<RoundMemory['checkpoint']>;
  cross: ReturnType<CrossPlatformLog['checkpoint']>;
  /** 认知板已提交条目(FACT/FAIL/CLAIM——回滚时与轮次一起回滚)。 */
  board?: ReturnType<SharedBoard['checkpoint']>;
  fortuneMarket: FortuneMarketState;
  fortunePrices: Array<{ round: number; up: number; down: number }>;
  directorEvents: ConsumedDirectorEvent[];
  logSizes: Record<string, number>;
  platforms: Record<string, {
    database: Uint8Array;
    startTime: Date;
    clock: ReturnType<Clock['checkpoint']>;
    agents: Array<ReturnType<SocialAgent['checkpoint']>>;
    beliefs: Record<number, BeliefState>;
    snapshots: BeliefTracker['trajectory']['snapshots'];
    envSnapshots: RoundSnapshot[];
  }>;
}

/**
 * 活动门控概率 = activity_level × 剧情权重系数。
 * 核心主角(权重≥80)几乎每轮行动;重要配角(50-79)正常;路人(<50)只偶尔表态。
 */
export function participationProbability(activityLevel: number, plotParticipation: number): number {
  const factor = plotParticipation >= 80 ? 1.3 : plotParticipation >= 50 ? 1.0 : 0.6;
  return Math.min(1, Math.max(0.1, activityLevel * factor));
}

/**
 * 阶梯启动(冷启动爬坡,对齐 Agensh staggered activation 的意图):
 * 开局推荐表是空的,全员齐跑只会互相围观空转——先让核心角色(权重≥80)把
 * 舆论场立起来,配角第 2 轮起全力,路人前 6 轮线性进场。轮次的确定函数,
 * checkpoint 续跑重放一致;顺带省 token:前期轮次低权重角色不调 LLM。
 */
export function activationRamp(roundNum: number, plotParticipation: number): number {
  if (plotParticipation >= 80) return 1;
  if (plotParticipation >= 50) return roundNum >= 2 ? 1 : 0.5;
  return roundNum >= 6 ? 1 : roundNum / 6;
}

export class WonderwallService {
  /** 共享记忆池:所有 agent 的对话流(发言/动作)累积——每个 agent 通过环境观察读到完整世界对话流。 */

  private readonly logger = {
    log: (...args: unknown[]) => console.log(`[Wonderwall]`, ...args),
    warn: (...args: unknown[]) => console.warn(`[Wonderwall]`, ...args),
    error: (...args: unknown[]) => console.error(`[Wonderwall]`, ...args),
  };

  constructor(private readonly llmService: LlmGateway) {}

  /** 从 bookId 解析图谱 id(book.json 的 tianyanGraphId——bookId 是 books/ 的相对路径)。 */
  private resolveGraphId(bookId: string): string {
    try {
      const projectRoot = process.env.SKOOB_PROJECT_ROOT ?? process.cwd();
      const bookJson = path.join(projectRoot, 'books', bookId, 'book.json');
      if (fs.existsSync(bookJson)) {
        const cfg = JSON.parse(fs.readFileSync(bookJson, 'utf-8')) as { tianyanGraphId?: string };
        return cfg.tianyanGraphId ?? '';
      }
    } catch {
      // 忽略——无图谱 id 则图谱写入/注入跳过。
    }
    return '';
  }

  /** 任务2/3:书内剧情注入——源文件(世界观/大纲/卷纲)+ 章节进度 → agent 环境观察。
   * 按编排进度分层:有什么注入什么(大纲/卷纲/章节摘要/钩子随书进度出现)。 */
  private injectBookNarrative(
    bookId: string,
    agents: Record<string, SocialAgent[]>,
    roundNum: number,
    agentRelations?: Record<string, Array<{ other: string; rel: string }>>,
    guidanceInSystem = false,
  ): void {
    try {
      const projectRoot = process.env.SKOOB_PROJECT_ROOT ?? process.cwd();
      const storyDir = path.join(projectRoot, 'books', bookId, 'story');
      const guidance = ['outline/story_frame.md', 'outline/volume_map.md', 'outline/cycle_plan.md']
        .map((rel) => {
          const p = path.join(storyDir, rel);
          return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : '';
        })
        .filter((s) => s.trim())
        .join('\n\n')
        .slice(0, 3000);
      // simulationGuidance 已把同一批源文件放进 system（所有智能体共享、可缓存），
      // 这里再塞进每个智能体的观察区就是逐轮重复计费——只保留章节进度。
      if (!guidanceInSystem && !guidance.trim()) return;
      // 章节进度(最近章节标题——正文进度)
      const chaptersDir = path.join(projectRoot, 'books', bookId, 'chapters');
      let chapterProgress = '';
      try {
        const files = fs.readdirSync(chaptersDir).filter((f) => f.endsWith('.md')).sort();
        if (files.length > 0) {
          const last = files[files.length - 1];
          const title = fs.readFileSync(path.join(chaptersDir, last), 'utf-8').split('\n')[0]?.replace(/^#\s*/, '') ?? '';
          chapterProgress = `剧情进度: 已到第 ${files.length} 章${title ? `《${title}》` : ''}`;
        }
      } catch {
        chapterProgress = '';
      }
      const narrativeBlock = [
        '## 书内剧情(按编排进度注入)',
        guidanceInSystem ? '' : guidance.trim(),
        chapterProgress ? `- ${chapterProgress}` : '',
      ].filter(Boolean).join('\n');
      // 智能体关系(图谱边):当前 agent 与相关实体的关系——注入"你与 X: OPPOSES/ALLIED_WITH..."
      const relations = agentRelations ?? {};
      for (const platformAgents of Object.values(agents)) {
        for (const agent of platformAgents) {
          const uid = Reflect.get(agent.userInfo, "uid");
          const agentRelations = relations[typeof uid === "string" ? uid : String(agent.userInfo?.name ?? '')] ?? [];
          const relationBlock = agentRelations.length > 0
            ? `\n## 你的关系(图谱)\n${agentRelations.map((r) => `- 与 ${r.other}: ${r.rel}`).join('\n')}`
            : '';
          const base = (agent.environment as { extraObservationContext?: string }).extraObservationContext?.trim() ?? '';
          (agent.environment as { extraObservationContext?: string }).extraObservationContext =
            `${base ? `${base}\n\n` : ''}${narrativeBlock}${relationBlock}`.slice(0, 6000);
        }
      }
    } catch {
      // 书内注入失败不中断仿真。
    }
  }

  async runSimulation(config: SimulationRunConfig): Promise<{ success: boolean; message: string }> {
    const raw = config.bookId
      ? await getBookPersistence().readFile(config.bookId, "story/tianyan/algorithm_configs.json")
      : null;
    const controls = effectiveAlgorithmConfig(raw);
    if (!simulationEnabled(controls)) throw new SimulationDisabledError("仿真已关闭，已有预演数据保留。");
    if (config.bookId && controls?.cast?.length) {
      const allowed = new Set(controls.cast);
      config = { ...config, agentConfigs: config.agentConfigs.filter(agent => allowed.has(String(agent.name ?? ""))) };
      if (!config.agentConfigs.length) throw new SimulationDisabledError("本场没有选中的参演智能体，跳过仿真。");
    }
    this.logger.log(`Starting simulation ${config.simulationId}...`);
    const checkpointStore = new SimulationCheckpoint<CommittedSimulation>(config.simulationDir, simulationFingerprint(config));
    let checkpoint = checkpointStore.load();
    if (checkpoint && checkpoint.round >= config.roundsPerPlatform && new DirectorEvents().loadEvents(config.simulationDir).length > 0) checkpoint = undefined;
    // Keep the previous run for audit if inputs changed or an older release had
    // no restorable checkpoint. Never mix an old database with fresh agents.
    if (!checkpoint && fs.existsSync(config.simulationDir) && fs.readdirSync(config.simulationDir).some(name => name.endsWith('.db') || name === 'checkpoint.bin')) {
      const archived = `${config.simulationDir}.previous-${Date.now()}`;
      fs.renameSync(config.simulationDir, archived);
      fs.mkdirSync(config.simulationDir, { recursive: true });
      for (const name of ['director_events.json', 'counterfactual_injection.json']) {
        if (fs.existsSync(path.join(archived, name))) fs.copyFileSync(path.join(archived, name), path.join(config.simulationDir, name));
      }
      const idByName = new Map(config.agentConfigs.map((cfg) => [String(cfg.name ?? ''), Number(cfg.agent_id ?? 0)] as const));
      const carried = carryOverBoard(archived, config.simulationDir, idByName);
      if (carried > 0) this.logger.log(`认知板跨卷延续 ${carried} 条 FACT/FAIL`);
    }
    fs.mkdirSync(config.simulationDir, { recursive: true });
    const logNames = ['events.jsonl', 'twitter/actions.jsonl', 'reddit/actions.jsonl'];
    if (checkpoint) {
      for (const name of logNames) {
        const file = path.join(config.simulationDir, name);
        if (fs.existsSync(file) && fs.statSync(file).size > (checkpoint.logSizes[name] ?? 0)) {
          // Keep interrupted attempts for audit, but don't feed rolled-back actions
          // into the next outline as if they belonged to committed history.
          fs.copyFileSync(file, `${file}.interrupted-${Date.now()}`);
          fs.truncateSync(file, checkpoint.logSizes[name] ?? 0);
        }
      }
      const history = directorEventsHistory(config.simulationDir);
      const committedIds = new Set(checkpoint.directorEvents.map(event => event.id));
      const replay = history.filter(event => !committedIds.has(event.id));
      const director = new DirectorEvents();
      const pending = director.loadEvents(config.simulationDir);
      const queued = new Map([...replay, ...pending].map(event => [event.id, { ...event, injected_at_round: null }]));
      fs.writeFileSync(path.join(config.simulationDir, 'director_events.json'), JSON.stringify([...queued.values()]));
      fs.writeFileSync(path.join(config.simulationDir, 'director_events_history.json'), JSON.stringify(checkpoint.directorEvents));
    }
    const sharedConversation = checkpoint?.sharedConversation ?? [...(config.initialSharedMemory ?? [])];

    const logManager = new SimulationLogManager(config.simulationDir);
    // Reuse recorded actions as an extractive history; routine memory maintenance
    // must not add a paid model request or block the next simulation round.
    const roundMemory = new RoundMemory(undefined, 60, 6);
    const crossPlatformLog = new CrossPlatformLog(15);
    // 认知板(FACT/FAIL/CLAIM):构造时从 shared_board.jsonl 读回;checkpoint 恢复
    // 时回滚到已提交状态(在下方 checkpoint 分支)。
    const board = new SharedBoard(config.simulationDir);

    // 1:1 集成：counterfactual loader / director events / agent guidelines
    const counterfactualLoader = new CounterfactualLoader();
    const counterfactualSpec = counterfactualLoader.loadInjection(config.simulationDir);
    const directorEvents = new DirectorEvents();

    // 1:1 with Python SimulationRunner: persist run_state.json so the frontend
    // poll loop sees a live runner_status/current_round/action counts instead of
    // idle/0 until trajectory.json appears at the very end.
    const allRoundActions: Array<Record<string, unknown>> = checkpoint?.actions ?? [];
    // 金融修炼体系:气运市场(恒定乘积 AMM)。agent 按 financial_style 每轮执行
    // 金融操作(做市/杠杆投机/虹吸/花钱积攒器用),结果写入 trajectory.fortune_market。
    const fortuneBehaviors: FortuneAgentBehavior[] = [];
    const FORTUNE_STYLES = ['market_maker', 'speculator', 'predator', 'investor'] as const;
    for (const cfg of config.agentConfigs) {
      const rawStyle = String(cfg.financial_style ?? '');
      // 配置缺金融风格时按 agent_id 多样化分配,避免全部默认 speculator 一边倒
      // 推高气运价格;四种风格混合才能体现做市/杠杆/虹吸/花钱积攒器用各路径。
      const style = (FORTUNE_STYLES as readonly string[]).includes(rawStyle)
        ? rawStyle as FortuneAgentBehavior['tradingStyle']
        : FORTUNE_STYLES[Number(cfg.agent_id ?? 0) % FORTUNE_STYLES.length];
      fortuneBehaviors.push({
        agentId: Number(cfg.agent_id ?? 0),
        tradingStyle: style,
        initialFunds: Number(cfg.initial_funds ?? 1000),
        leverageLimit: Number(cfg.leverage_limit ?? 2),
        drainTendency: Number(cfg.drain_tendency ?? 0.3),
        spendPower: Number(cfg.spend_power ?? 0.1),
        marketMakerBudget: Number(cfg.market_maker_budget ?? 100),
        marketBias: Number(cfg.market_bias ?? 0.5),
      });
    }
    const fortuneMarket = checkpoint?.fortuneMarket ?? createFortuneMarket(fortuneBehaviors, config.marketConfig);
    const fortunePriceSeries: Array<{ round: number; up: number; down: number }> = checkpoint?.fortunePrices ?? [];
    const startedAt = checkpoint?.startedAt ?? new Date().toISOString();
    const writeRunState = (
      runnerStatus: string,
      roundCount: number,
      error?: string,
    ) => {
      const runStatePath = path.join(config.simulationDir, 'run_state.json');
      const counts: Record<string, number> = {};
      const platformRounds: Record<string, number> = {};
      for (const a of allRoundActions) {
        const p = String(a.platform || '').toLowerCase();
        counts[p] = (counts[p] || 0) + 1;
        platformRounds[p] = Math.max(
          platformRounds[p] || 0,
          Number(a.round ?? a.round_num ?? 0) + 1,
        );
      }
      const data = {
        simulation_id: config.simulationId,
        runner_status: runnerStatus,
        current_round: roundCount,
        total_rounds: config.roundsPerPlatform,
        simulated_hours: roundCount,
        total_simulation_hours: config.roundsPerPlatform,
        progress_percent: Math.round((roundCount / Math.max(config.roundsPerPlatform, 1)) * 1000) / 10,
        twitter_current_round: platformRounds['twitter'] || 0,
        reddit_current_round: platformRounds['reddit'] || 0,
        polymarket_current_round: platformRounds['polymarket'] || 0,
        twitter_actions_count: counts['twitter'] || 0,
        reddit_actions_count: counts['reddit'] || 0,
        polymarket_actions_count: counts['polymarket'] || 0,
        total_actions_count: allRoundActions.length,
        started_at: startedAt,
        updated_at: new Date().toISOString(),
        completed_at: runnerStatus === 'completed' ? new Date().toISOString() : null,
        error: error || null,
      };
      try {
        fs.writeFileSync(runStatePath, JSON.stringify(data, null, 2), 'utf-8');
      } catch (e) {
        this.logger.warn(
          `Failed to write run_state.json: ${(e as Error).message}`,
        );
      }
    };

    const platforms: Record<string, any> = {};
    const platformTasks: Promise<void>[] = [];
    let committedRounds = checkpoint?.round ?? 0;
    if (checkpoint) {
      roundMemory.restore(checkpoint.memory);
      crossPlatformLog.restore(checkpoint.cross);
      if (checkpoint.board) board.restore(checkpoint.board);
    }
    try {
      config.signal?.throwIfAborted();

      const beliefTrackers: Record<string, BeliefTracker> = {};
      for (const platformName of config.platforms) {
        beliefTrackers[platformName] = new BeliefTracker(
          { simulation_requirement: config.simulationRequirement, agent_configs: config.agentConfigs },
          config.simulationDir, platformName,
        );
      }

      for (const platformName of config.platforms) {
        const dbPath = `${config.simulationDir}/${platformName}.db`;
        const channel = new Channel();
        const saved = checkpoint?.platforms[platformName];
        if (saved) {
          for (const suffix of ['-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
          fs.writeFileSync(dbPath, saved.database);
        }

        // P1-10:按平台注册表创建(支持 twitter/reddit/weibo/qidian/tieba/douyin)。
        const platformConfig = getPlatformConfig(platformName);
        if (platformConfig) {
          // P2:平台推荐算法权重覆盖(页面③编辑的算法配置)——缺省用平台注册表。
          const weightsOverride = config.platformWeights?.[platformName];
          const recsysWeights = weightsOverride ?? platformConfig.recsysWeights;
          // 推荐算法:注册表标 twhin 的平台(twitter)统一降级 REDDIT——TWHIN 依赖
          // embedding 服务,本地不可用 → rec 表空 → agent 看不到帖子 → 零互动。
          // REDDIT 是本地统计推荐(无外部依赖),保证每轮 rec 表有内容。
          const recsysType = RecsysType.REDDIT;
          const clock = new Clock(60);
          if (saved) clock.restore(saved.clock);
          platforms[platformName] = new SocialMediaPlatform(
            dbPath, channel, clock, saved?.startTime ?? new Date(), platformConfig.showScore, true,
            recsysType, 5, platformConfig.showScore ? 100 : 5, 5,
            false, recsysWeights,
          );
        } else {
          this.logger.warn(`Unknown platform: ${platformName}`);
          continue;
        }

        // running() 是 async，内部抛错会让 Promise reject；若无人 catch 会触发
        // unhandledRejection 让整个后端进程崩溃（Node 24 默认 throw）。
        // allSettled 在仿真结束才 await，远在 running() 启动之后，所以 reject 会先
        // 成为 unhandled。这里 catch 后只记录日志（不 re-throw），让单平台崩溃
        // 不影响其他平台和整个后端进程。
        platformTasks.push(
          platforms[platformName].running().catch((err: unknown) => {
            platforms[platformName].channel?.close(err);
            this.logger.error(
              `Platform ${platformName} message loop crashed: ${(err as Error).message}`,
              (err as Error).stack,
            );
          }),
        );
        this.logger.log(`Platform ${platformName} message loop started`);
      }

      // Create agents for each platform
      const envs: Record<string, WonderwallEnv> = {};
      const agents: Record<string, SocialAgent[]> = {};

      // 私信白名单(密谋线):图谱里有关系边的角色才能互私信——不认识的人不能私聊。
      // agentRelations 整体缺省(无图谱数据)→ undefined=不设防;某角色无任何关系边 → 空集=禁私信。
      const dmTargetsByName = new Map<string, Set<string>>();
      for (const [name, edges] of Object.entries(config.agentRelations ?? {})) {
        dmTargetsByName.set(name, new Set(edges.map((edge) => edge.other)));
      }

      for (const platformName of config.platforms) {
        if (!platforms[platformName]) continue;

        const platformAgentGraph = new AgentGraph();
        const env = new WonderwallEnv(platformAgentGraph, platforms[platformName]);

        // R2 修复：接通 WonderwallEnv 的 RoundAnalyzer 集成路径，使 step() 末尾的
        // addSnapshot + save 真正生效（参见 wonderwall-env.ts:104-141）。
        const beliefTracker = beliefTrackers[platformName];
        const saved = checkpoint?.platforms[platformName];
        if (saved) {
          beliefTracker.beliefStates = Object.fromEntries(Object.entries(saved.beliefs).map(([id, value]) => [id, Object.assign(new BeliefState(), value)]));
          beliefTracker.trajectory.snapshots = saved.snapshots;
          env.roundNum = checkpoint!.round;
        }
        const envBeliefStates = new Map<number, BeliefState>();
        for (const [aidStr, bs] of Object.entries(beliefTracker.beliefStates)) {
          envBeliefStates.set(Number(aidStr), bs);
        }
        env.roundAnalyzer = new RoundAnalyzer(beliefTracker.topics);
        env.beliefStates = envBeliefStates;
        env.trajectory = new EnvSimulationTrajectory();
        env.trajectory.topics = beliefTracker.topics;
        if (saved) env.trajectory.snapshots = saved.envSnapshots.map(value => Object.assign(new RoundSnapshot(value.roundNum), value));
        env.trajectoryPath = path.join(config.simulationDir, 'trajectory.json');

        envs[platformName] = env;
        agents[platformName] = [];

        // 微博形态动作集:发帖/评论/转发/引用/点赞/关注——事件发酵 + 评论区对话链。
        // (MiroFish/MiroShark 原版 twitter 无评论,评论仅 reddit 有;小说场景要
        // 「发帖回帖」对话流——twitter 补 create_comment,引擎/DB/前端全部就绪。)
        // send_dm=私信密谋线(仅收发可见);record_memo=认知板搭车记录(不占动作)。
        const twitterActions = ['create_post', 'create_comment', 'like_post', 'repost', 'follow', 'do_nothing', 'quote_post', 'send_dm', 'record_memo'];
        const redditActions = ['like_post', 'dislike_post', 'create_post', 'create_comment', 'like_comment', 'dislike_comment', 'search_posts', 'search_user', 'trend', 'refresh', 'do_nothing', 'follow', 'mute', 'send_dm', 'record_memo'];

        for (const agentCfg of config.agentConfigs) {
          const agentId = Number(agentCfg.agent_id || 0);
          const userInfo = {
            uid: typeof agentCfg.agent_uid === "string" ? agentCfg.agent_uid : undefined,
            name: String(agentCfg.name || agentCfg.username || `Agent_${agentId}`),
            userName: String(agentCfg.username || `agent_${agentId}`),
            bio: String(agentCfg.description || ''),
            personality: String(agentCfg.user_char || ''),
          };

          let systemMessage: string;
          let availableActions: string[];
          let environment: BaseEnvironment;

          // 拼装顺序决定前缀缓存：平台说明 → 世界指导 → 激活编排（同一次仿真所有智能体一致）
          // → 个人画像/权重/身份边界 → 角色契约/信念（逐智能体、逐轮变化，只能放最后）。
          let profileBlock: string;
          if (platformName === 'twitter') {
            const promptBuilder = new TwitterPromptBuilder();
            systemMessage = promptBuilder.buildSystemPrompt(userInfo);
            profileBlock = promptBuilder.buildProfileBlock(userInfo);
            availableActions = twitterActions;
            const socialAction = new SocialAction(agentId, platforms[platformName].channel);
            environment = new SocialEnvironment(socialAction, platforms[platformName].dbCursor);
          } else {
            const promptBuilder = new RedditPromptBuilder();
            systemMessage = promptBuilder.buildSystemPrompt(userInfo);
            profileBlock = promptBuilder.buildProfileBlock(userInfo);
            availableActions = redditActions;
            const socialAction = new SocialAction(agentId, platforms[platformName].channel);
            environment = new SocialEnvironment(socialAction, platforms[platformName].dbCursor);
          }
          // P0-8:世界运行真相(仿真指导)追加进 system message——agent 舆情行为
          // 必须符合世界规则/剧情方向,不能凭空演。
          if (config.simulationGuidance?.trim()) {
            systemMessage = `${systemMessage}\n\n${config.simulationGuidance.trim()}`;
          }
          systemMessage += '\n\n# 发言素材留存\n发帖、回复或私信时，在原动作 args 中附上可选 performance：scene 记录已知的剧情时间(time)、地点(location)、内外景(interiorExterior: INT/EXT/INT_EXT)，purpose 用一句话记录这一拍想达成什么，beats 按发生顺序记录可见动作(action)和实际对白(dialogue)。对白正文仍写原 content。只记录当前情境能够支持的内容；没有的信息省略，不能把平台时钟、轮次或发帖操作编成剧情时间、地点或肢体动作。目的不是思考过程。素材仅作留存，不改变本轮动作与世界结算。';
          if (config.materialContext?.scene) systemMessage += `\n本场已知场景：${JSON.stringify(config.materialContext.scene)}`;
          // P2:初始激活编排(④)——热点/方向/灵感并入世界指导,agent 感知讨论焦点。
          {
            const act = config.activation;
            const parts: string[] = [];
            if (act?.narrativeGuidance?.trim()) {
              parts.push(`叙事方向指引(灵感):${act.narrativeGuidance.trim()}`);
            }
            if (act?.narrativeDirection?.trim()) {
              parts.push(`整体故事弧线:${act.narrativeDirection.trim()}`);
            }
            if (act?.hotTopics?.length) {
              // 热门话题:舆情讨论聚焦点。天魔引擎接入后,可由其采集的小说领域
              // 话题方向(题材趋势/读者热点)替换或补充这里的静态热点。
              parts.push(`本作应趋势的热门话题:${act.hotTopics.join("、")}。讨论应围绕这些话题展开。`);
            }
            if (parts.length > 0) {
              systemMessage = `${systemMessage}\n\n# 初始激活编排\n${parts.join("\n")}`;
            }
          }
          systemMessage = `${systemMessage}\n\n${profileBlock}`;
          // 角色自己的记忆与手段（历次仿真沉淀，studio 收口器写卡、投影时渲染好）。
          // 紧跟画像、一场内不变，仍在前缀缓存的稳定段里。
          const memoryDigest = String(agentCfg.memory_digest ?? '').trim();
          if (memoryDigest) systemMessage = `${systemMessage}\n\n${memoryDigest}`;
          // P2:行为参数 + 剧情权重注入——agent 决策感知自己在剧中的分量/活跃度/立场。
          {
            const plotWeight = Number(agentCfg.plot_participation ?? 50);
            const activityLevel = Number(agentCfg.activity_level ?? 0.5);
            const influence = Number(agentCfg.influence_weight ?? 1.0);
            const stance = String(agentCfg.stance ?? 'neutral');
            const tier = plotWeight >= 80              ? '你是高参与度智能体:积极参与与你有关的事件,按自己的目标与立场行动。'
              : plotWeight >= 50
                ? '你的参与度中等:适度参与讨论,在与你有关的关键时刻表态。'
                : '你的参与度较低:少发言、多观察,只在被直接卷入时表态。';
            systemMessage = `${systemMessage}\n\n你的剧情权重(plot weight)为 ${plotWeight}/100,活跃度 ${activityLevel}、发帖频率 ${String(agentCfg.posts_per_hour ?? '—')}/h、舆论影响力 ${influence}、立场 ${stance}。\n${tier}`;
            const agentType = String(agentCfg.agent_type ?? '');
            const role = AGENT_TYPE_DEFS.find((entry) => entry.typeId === agentType);
            systemMessage += `\n\n# 身份边界\n你始终是「${userInfo.name}」${role ? `，角色类型：${role.zhLabel}；行为倾向：${role.behaviorHint}` : ''}。剧情权重只控制参与度，不改变身份或阵营。只能以自己的画像、目标与已知信息行动，不能把他人的经历、亲属、目标当成自己的。公共剧情方向和其他人的发言不代表你的个人经历，也不代表你已经知道尚未获知的秘密。`;
            if (agentType === 'background') {
              systemMessage += '\n你代表地点、器物或规则的状态；除非自身画像明确赋予人格，否则只表达自身可观察的变化和影响，不能虚构人类亲属、个人经历或冒充在场人物。无相关变化时选择 do_nothing。';
            } else if (agentType === 'faction_leader') {
              systemMessage += '\n按自身画像代表所属势力及其利益，不能把其他角色的私人经历据为己有。';
            }
            // 私信密谋线+认知底账的使用指引(对齐 Agensh:协作协议写进 prompt,
            // 光靠工具描述模型不会主动用)。与 send_dm 工具/memo 搭车字段一一对应。
            systemMessage += `\n\n# 私下与底账
- send_dm(私信):给一个你认识的角色发点对点私信,只有你们两人看得见,绝不会出现在公共舆论里。密谋、结盟、拉拢、交易、威胁、提醒、约定暗号——凡是你不想让对手和围观者知道的,都走私信。有盟友或敌人时,适度用私信推进暗中布局,这是暗线。
- 记底账(memo):每轮做动作时,在 JSON 里顺手带一个可选的 memo 字段(不占用你的动作)。这一轮试了某条线毫无水花,记 {"kind":"FAIL","text":"..."}——下一卷不要再试;确认了关于世界的重要事实,记 FACT;你眼下正在推进的行动线,记 CLAIM。底账每轮开头会回到你眼前,别重复踩已经 FAIL 过的路。`;
          }

          const agent = new SocialAgent({
            agentId, userInfo,
            channel: platforms[platformName].channel,
            llmService: this.llmService,
            environment,
            systemMessage, availableActions,
            agentGraph: platformAgentGraph,
            // 输出语言从统一需求检测(含中文→zh,否则 en)——不走环境变量。
            locale: /[\u4e00-\u9fff]/.test(config.simulationRequirement ?? "") ? "zh" : "en",
            // observability 事件写到 simDir(绝不 fallback 到 vite root)。
            simulationDir: config.simulationDir,
            // 私信白名单:有关系数据时按图谱关系限定,没有则不限制。
            dmTargets: config.agentRelations === undefined ? undefined : [...(dmTargetsByName.get(userInfo.uid ?? userInfo.name) ?? [])],
          });

          platformAgentGraph.addAgent(agentId, agent);
          agents[platformName].push(agent);
          if (!saved) await platforms[platformName].signUp(agentId, [userInfo.userName, userInfo.name, userInfo.bio]);
        }
      }

      // 1:1 集成：inject posting rules into all agent graphs (Python: inject_posting_rules_into_graph)
      for (const platformName of config.platforms) {
        const graph = envs[platformName]?.['agentGraph'];
        if (graph) {
          AgentGuidelines.injectPostingRulesIntoGraph(graph);
        }
      }

      if (checkpoint) {
        for (const [name, saved] of Object.entries(checkpoint.platforms)) {
          agents[name].forEach((agent, index) => agent.restore(saved.agents[index]));
        }
        this.logger.log(`Resuming ${config.simulationId} from committed round ${checkpoint.round}`);
      }

      // P2:活动门控——每轮 agent 参与概率 = activity_level × 剧情权重系数。
      // 核心主角(权重≥80)几乎每轮行动;路人(权重<50)只偶尔表态——省 token 且戏份符合权重。
      const gateById = new Map<number, { probability: number; plot: number }>();
      for (const agentCfg of config.agentConfigs) {
        const aid = Number(agentCfg.agent_id ?? 0);
        const activity = Number(agentCfg.activity_level ?? 0.5);
        const plot = Number(agentCfg.plot_participation ?? 50);
        gateById.set(aid, { probability: participationProbability(activity, plot), plot });
      }

      // Run simulation rounds

      // P2:初始激活编排——首轮前注入种子帖(对齐 MiroShark initial_posts:
      // 由对应 agent 发出初始帖子,启动舆论场)。直接走数据动作(不走 env.step),
      // 避免轮次偏移;动作记入 allRoundActions,trajectory/时间线可见。
      const activationPosts = config.activation?.initialPosts ?? [];
      if (!checkpoint && activationPosts.length > 0) {
        for (const platformName of config.platforms) {
          const platformAgents = agents[platformName];
          if (!platformAgents || platformAgents.length === 0) continue;
          for (const post of activationPosts) {
            const posterId = Number(post.posterAgentId ?? -1);
            const poster = platformAgents.find((a) => a.agentId === posterId)
              ?? (posterId >= 0 ? platformAgents[posterId] : undefined)
              ?? (post.author ? platformAgents.find((a) => a.userInfo.name === post.author) : undefined);
            if (!poster) {
              this.logger.warn(`[activation] no agent for initial post (posterAgentId=${posterId} author=${String(post.author ?? "-")})`);
              continue;
            }
            await poster.performActionByData("create_post", { content: String(post.content ?? "") });
            allRoundActions.push({
              agent_id: poster.agentId,
              agent_name: poster.userInfo.name,
              action_type: "create_post",
              action_args: { content: String(post.content ?? "") },
              action_result: null,
              round: 0,
              platform: platformName,
            });
          }
          this.logger.log(`[activation] injected ${activationPosts.length} initial post(s) on ${platformName}`);
        }
      }

      // Phase 3 Task 7:本轮已消费的导演事件历史(注入 trajectory.json 的 director_events 字段)。
      const consumedDirectorEvents: ConsumedDirectorEvent[] = checkpoint?.directorEvents ?? [];
      const saveCheckpoint = (round = committedRounds) => {
        checkpointStore.save({
          round, startedAt, actions: allRoundActions, sharedConversation,
          memory: roundMemory.checkpoint(), cross: crossPlatformLog.checkpoint(),
          board: board.checkpoint(),
          fortuneMarket, fortunePrices: fortunePriceSeries, directorEvents: consumedDirectorEvents,
          logSizes: Object.fromEntries(logNames.map(name => {
            const file = path.join(config.simulationDir, name);
            return [name, fs.existsSync(file) ? fs.statSync(file).size : 0];
          })),
          platforms: Object.fromEntries(Object.entries(agents).map(([name, list]) => [name, {
            database: platforms[name].db.serialize(), startTime: platforms[name].startTime,
            clock: platforms[name].sandboxClock.checkpoint(), agents: list.map(agent => agent.checkpoint()),
            beliefs: beliefTrackers[name].beliefStates, snapshots: beliefTrackers[name].trajectory.snapshots,
            envSnapshots: envs[name].trajectory!.snapshots,
          }])),
        });
      };
      if (!checkpoint) saveCheckpoint();
      writeRunState('running', committedRounds);

      for (let roundNum = committedRounds; roundNum < config.roundsPerPlatform; roundNum++) {
        config.signal?.throwIfAborted();
        // 仿真总开关独立于任务取消：保留本轮检查点，结束预演后继续创作。
        const enabled = !config.bookId || simulationEnabled(effectiveAlgorithmConfig(
          await getBookPersistence().readFile(config.bookId, "story/tianyan/algorithm_configs.json"),
        ));
        config.signal?.throwIfAborted();
        if (!enabled) break;
        const simulatedDay = Math.floor(roundNum / 24) + 1;
        const simulatedHour = roundNum % 24;
        roundMemory.startRound(roundNum, simulatedDay, simulatedHour);
        // 任务2/3:注入层级(按编排进度——有什么注入什么)——每 6 轮读书内
        // 源文件(世界观/大纲/卷纲)+ 章节进度,注入 agent 环境观察。
        if (config.bookId && roundNum % 6 === 0) {
          this.injectBookNarrative(config.bookId, agents, roundNum, config.agentRelations, Boolean(config.simulationGuidance?.trim()));
        }

        // 1:1 集成：consume director events at round boundary (Python: consume_pending_events)
        const pendingEvents = directorEvents.consumePending(config.simulationDir, roundNum + 1);
        if (pendingEvents.length > 0) {
          consumedDirectorEvents.push(...pendingEvents);
          this.logger.log(`Director Mode: injected ${pendingEvents.length} event(s) at round ${roundNum + 1}`);
          for (const platformName of config.platforms) {
            for (const evt of pendingEvents) {
              directorEvents.injectEvent(agents[platformName] || [], evt, roundNum + 1);
            }
          }
        }

        // 1:1 集成：apply counterfactual injection (Python: load_counterfactual + injection_prefix_for_round)
        if (counterfactualSpec) {
          for (const platformName of config.platforms) {
            counterfactualLoader.applyInjection(agents[platformName] || [], counterfactualSpec, roundNum + 1);
          }
        }

        // ── Phase 0.2: 压缩摘要注入 agent 感知 ──
        // 必须在每轮开始时设置：恢复运行（resume）时 agent 是新建的，
        // 上一进程在轮末预置的观察上下文不会存在——轮末预置等价于本轮开始重设，
        // buildContext(roundNum) 与上轮结束时为该轮准备的 buildContext(roundNum) 完全一致。
        try {
          const memoryContext = roundMemory.buildContext(roundNum);
          if (memoryContext.trim()) {
            for (const platformName of config.platforms) {
              const platformAgents = agents[platformName];
              if (!platformAgents) continue;
              for (const agent of platformAgents) {
                setObservationContext(agent.environment, 'compressed', `[Compressed History]\n${memoryContext}`);
              }
            }
          }
        } catch (e) {
          this.logger.warn(`[memory] summary injection failed: ${(e as Error).message}`);
        }

        for (const platformName of config.platforms) {
          if (!agents[platformName] || agents[platformName].length === 0) continue;

          const platformLogger = platformName === 'twitter'
            ? logManager.getTwitterLogger()
            : logManager.getRedditLogger();

          platformLogger.logRoundStart(roundNum, simulatedHour);

          for (const agent of agents[platformName]) {
            const digest = crossPlatformLog.buildDigest(agent.agentId, platformName);
            setObservationContext(agent.environment, 'cross', digest ?? '');
          }

          // 认知板+私信轮首投递:板子给「跨轮底账」(自己的 FACT/FAIL/CLAIM + 公共
          // 舆情定论,FAIL 止血不再重推死线),私信给「暗线」(仅收发双方可见的密谋)。
          for (const agent of agents[platformName]) {
            const boardBlock = board.renderFor(agent.agentId);
            if (boardBlock) setObservationContext(agent.environment, 'board', boardBlock);
            const dmBlock = this.renderRecentDms(platforms[platformName].dbCursor, agent.agentId);
            if (dmBlock) setObservationContext(agent.environment, 'dm', dmBlock);
          }

          const actionMap = new Map<SocialAgent, ManualAction | LLMAction>();
          for (const agent of agents[platformName]) {
            // 活动门控×阶梯启动:命中概率 → LLM 决策;未命中 → 直接 do_nothing(不调 LLM,省 token)。
            const gate = gateById.get(agent.agentId) ?? { probability: 0.7, plot: 50 };
            const participation = gate.probability * activationRamp(roundNum, gate.plot);
            actionMap.set(agent, Math.random() < participation ? new LLMAction() : new ManualAction('do_nothing'));
          }
          await envs[platformName].step(actionMap, config.signal);

          const actualActions = this.collectActions(platformName, roundNum, agents[platformName], platforms[platformName].dbCursor, config);
          allRoundActions.push(...actualActions);
          // 认知板收割:agent 决策时 record_memo 搭车写的条目落板(零新增 LLM 调用)。
          for (const agent of agents[platformName]) {
            if (!agent.lastMemo) continue;
            board.append({
              round: roundNum + 1,
              agentId: agent.agentId,
              agentName: agent.userInfo.name,
              kind: agent.lastMemo.kind,
              text: agent.lastMemo.text,
            });
          }
          // 图谱写入(对齐 MiroFish):每轮 agent 活动 → graphBuilder.recordAgentActivity(事件+关系+状态)。
          if (config.graphRecorder && config.bookId) {
            const graphId = this.resolveGraphId(config.bookId);
            for (const action of actualActions) {
              const a = action as { agent_name?: string; agent_uid?: string; agent_id?: unknown; action_type?: string; action_args?: Record<string, unknown>; round?: number; material?: SimulationMaterial };
              const args = a.action_args ?? {};
              const content = String(args.content ?? '').trim();
              const targets = Array.isArray(args.target_ids)
                ? args.target_ids.map(String)
                : typeof args.target === 'string' && args.target
                  ? [args.target]
                  : [];
              await config.graphRecorder({
                graphId,
                agentName: String(a.agent_name ?? a.agent_id ?? ''),
                ...(a.agent_uid ? { agentUid: a.agent_uid } : {}),
                actionType: String(a.action_type ?? ''),
                ...(content ? { content } : {}),
                ...(targets.length > 0 ? { targets } : {}),
                round: Number(a.round ?? roundNum + 1),
                ...(a.material ? { material: a.material } : {}),
              }).catch(error => {
                config.signal?.throwIfAborted();
                if (error instanceof Error && error.name === "AbortError") throw error;
                this.logger.warn("Graph activity projection pending:", error);
              });
            }
          }
          // 图谱注入(对齐 MiroFish):读图谱关系/事件/世界状态 → 合并进 agent 环境观察。
          if (config.graphReader && config.bookId) {
            const graphId = this.resolveGraphId(config.bookId);
            for (const platformName of config.platforms) {
              const platformAgents = agents[platformName];
              if (!platformAgents) continue;
              for (const agent of platformAgents) {
                const agentName = String(agent.userInfo?.name ?? '');
                const uid = Reflect.get(agent.userInfo, "uid");
                const block = await config.graphReader(graphId, agentName, roundNum + 1, typeof uid === "string" ? uid : undefined).catch(error => {
                  config.signal?.throwIfAborted();
                  if (error instanceof Error && error.name === "AbortError") throw error;
                  const message = error instanceof Error ? error.message : String(error);
                  this.logger.warn("Graph context unavailable:", message);
                  return `图谱读取暂未完成：${message}。已保留当前仿真素材，可继续观察或补查。`;
                });
                setObservationContext(agent.environment, 'graph', block);
              }
            }
          }
          // 共享记忆池:每个 agent 的发言/动作累积(世界对话流——所有智能体共享)。
          for (const action of actualActions) {
            const content = String((action.action_args as Record<string, unknown> | undefined)?.content ?? '').trim();
            sharedConversation.push(
              `[轮${String(action.round ?? roundNum + 1)}][${String(action.agent_name ?? action.agent_id ?? '?')}]${content ? ` 说: ${content.slice(0, 200)}` : ` 动作: ${String(action.action_type ?? '')}`}`,
            );
          }
          // 每轮行为实时回调(推给用户——舆情推演过程可见)。
          await config.onRoundActions?.(roundNum, actualActions);
          roundMemory.record(platformName, roundNum, actualActions);
          // 共享记忆池注入:每轮把完整世界对话流注入 agent 环境观察(agent 感知所有智能体的互动)。
          if (sharedConversation.length > 0) {
            const worldConversation = sharedConversation.slice(-400).join('\n');
            for (const platformName2 of config.platforms) {
              const platformAgents2 = agents[platformName2];
              if (!platformAgents2) continue;
              for (const agent of platformAgents2) {
                setObservationContext(agent.environment, 'shared', `## 世界对话流(共享记忆)\n${worldConversation}`);
              }
            }
          }
          crossPlatformLog.record(platformName, actualActions);
          platformLogger.logRoundEnd(roundNum, actualActions.length);

          // R2 修复：真实接通 BeliefTracker.afterRound 调用链（belief-integration.ts:248）。
          const activeAgents: Array<[number, SocialAgent]> = agents[platformName].map(
            (agent) => [agent.agentId, agent],
          );
          const platformDbPath = `${config.simulationDir}/${platformName}.db`;
          beliefTrackers[platformName].afterRound(
            platformDbPath,
            envs[platformName],
            activeAgents,
            roundNum,
            actualActions,
          );
        }

        // ── Phase 0.1: 涌现候选生成（接主循环）──
        // 每轮结束时基于当前社交状态生成涌现候选（桥接者/派系/冲突）
        try {
          const emergenceState: SocialSimulationState = {
            runId: config.simulationId,
            round: roundNum,
            agents: [],
            communities: [],
            posts: [],
            events: [],
          };
          // 从所有平台收集 agent 和事件信息
          for (const platformName of config.platforms) {
            const platformAgents = agents[platformName];
            if (!platformAgents) continue;
            for (const agent of platformAgents) {
              emergenceState.agents.push({
                id: String(agent.agentId),
                factionId: null,
              });
            }
          }
          // 生成涌现候选（当前轮次指标为空，使用默认阈值）
          const emergenceMetrics: SocialMetricsSnapshot = {
            runId: config.simulationId,
            round: roundNum,
            bridgeCentrality: emergenceState.agents.map((a) => ({ agentId: a.id, score: 0 })),
            communityCohesion: [],
            polarization: { status: 'unavailable', score: 0 },
            suppression: [],
          };
          const candidates = generateEmergenceCandidates({
            metricSnapshotId: `snap-${config.simulationId}-r${roundNum}`,
            metrics: emergenceMetrics,
            socialState: emergenceState,
          });
          if (candidates.length > 0) {
            this.logger.log(`[emergence] round ${roundNum + 1}: ${candidates.length} candidate(s) generated`);
            // 将涌现候选写入 trajectory 的 emergence_candidates 字段
            // TODO: Phase 1+ 将候选注入事件流供 agent 感知
          }
        } catch (e) {
          // 涌现生成失败不中断仿真
          this.logger.warn(`[emergence] candidate generation failed: ${(e as Error).message}`);
        }

        await roundMemory.compactPreviousRound(roundNum);

        // 金融轮:气运市场交易(每轮一次,agent 按风格自动执行)。
        // 金融修炼算法配置:marketConfig.enabled=false 时关闭气运市场。
        if ((config.marketConfig?.enabled ?? true) && fortuneBehaviors.length > 0) {
          simulateFinancialRound(fortuneMarket, fortuneBehaviors, config.marketConfig, roundNum + 1);
          const p = fortunePrice(fortuneMarket);
          fortunePriceSeries.push({ round: roundNum + 1, up: Number(p.up.toFixed(4)), down: Number(p.down.toFixed(4)) });
        }
        saveCheckpoint(roundNum + 1);
        committedRounds = roundNum + 1;
        writeRunState('running', committedRounds);
      }

      // Save trajectory.json
      // R2 修复：合并 BeliefTracker.trajectory 的 snapshots/belief_trajectories/
      // opinion_convergence/turning_points 字段。
      const trajectoryPath = path.join(config.simulationDir, 'trajectory.json');
      const mergedSnapshots: Array<Record<string, unknown>> = [];
      const mergedBeliefTrajectories: Record<string, Array<Record<string, number>>> = {};
      const mergedConvergence: Record<string, number> = {};
      const mergedTurningPoints: Array<Record<string, unknown>> = [];
      const mergedTopics = new Set<string>();
      for (const platformName of config.platforms) {
        const tracker = beliefTrackers[platformName];
        if (!tracker) continue;
        for (const topic of tracker.trajectory.topics) {
          mergedTopics.add(topic);
        }
        for (const snap of tracker.trajectory.snapshots) {
          mergedSnapshots.push({
            round_num: snap.roundNum,
            timestamp: snap.timestamp,
            total_posts_created: snap.totalPostsCreated,
            total_engagements: snap.totalEngagements,
            active_agent_count: snap.activeAgentCount,
            belief_positions: Object.fromEntries(
              Object.entries(snap.beliefPositions).map(([k, v]) => [String(k), v]),
            ),
            belief_deltas: Object.fromEntries(
              Object.entries(snap.beliefDeltas).map(([k, v]) => [String(k), v]),
            ),
            viral_posts: snap.viralPosts,
            sentiment_summary: snap.sentimentSummary,
            platform: platformName,
          });
        }
        Object.assign(mergedBeliefTrajectories, tracker.trajectory.computeTrajectories());
        Object.assign(mergedConvergence, tracker.trajectory.computeConvergence());
        mergedTurningPoints.push(...tracker.trajectory.findTurningPoints());
      }
      const trajectoryData = {
        simulation_id: config.simulationId,
        simulation_requirement: config.simulationRequirement,
        agent_configs: config.agentConfigs,
        seed_markets: config.seedMarkets || [],
        platforms: config.platforms,
        rounds_per_platform: config.roundsPerPlatform,
        total_rounds: committedRounds,
        total_actions: allRoundActions.length,
        actions: allRoundActions,
        topics: Array.from(mergedTopics).sort(),
        snapshots: mergedSnapshots,
        belief_trajectories: mergedBeliefTrajectories,
        opinion_convergence: mergedConvergence,
        turning_points: mergedTurningPoints,
        // Phase 3 Task 7:推演产物注入创作编排契约(计划附录 C)。
        outline_paths: [] as unknown[],
        foreshadows: [] as unknown[],
        character_trajectories: computeCharacterTrajectories(
          mergedSnapshots as Array<{
            round_num: number;
            belief_positions: Record<string, Record<string, number>>;
          }>,
        ),
        director_events: consumedDirectorEvents,
        // 认知板全量 + 私信暗线(P0/P1):写作管线经 tianyan-input 消费——
        // board_log 供「角色行动线」、dm_log 供「暗线·密谋往来」素材。
        board_log: board.exportAll(),
        dm_log: this.exportDmLogs(platforms, config.platforms),
        // 金融修炼体系:气运市场价格曲线 + agent 财务终态 + 交易事件。
        fortune_market: fortuneBehaviors.length > 0
          ? {
              price_series: fortunePriceSeries,
              final: Object.fromEntries(
                Object.entries(fortuneMarket.agents).map(([id, a]) => {
                  // 显式类型:Object.entries 对 Record<number, X> 的 value 推断在 TS 5.9 下为 unknown,
                  // 容器内全新安装(lockfile 锁定 TS 5.9.3)会报 TS18046;本地旧 node_modules 未暴露。
                  const agent = a as { cash: number; sharesUp: number; sharesDown: number; debt: number; influence: number };
                  return [id, {
                    cash: Number(agent.cash.toFixed(2)),
                    shares_up: Number(agent.sharesUp.toFixed(2)),
                    shares_down: Number(agent.sharesDown.toFixed(2)),
                    debt: Number(agent.debt.toFixed(2)),
                    influence: Number(agent.influence.toFixed(2)),
                  }];
                }),
              ),
              events: fortuneMarket.events.map((e) => ({ ...(e as unknown as Record<string, unknown>) })),
            }
          : null,
        completed_at: new Date().toISOString(),
      };
      // 大纲推演产物(outline_paths.json / skeleton_index.json)已存在时覆盖前两字段。
      applyTrajectoryArtifacts(trajectoryData, config.simulationDir);
      fs.writeFileSync(trajectoryPath, JSON.stringify(trajectoryData, null, 2), 'utf-8');
      this.logger.log(
        `Trajectory saved to ${trajectoryPath} ` +
        `(${allRoundActions.length} actions, ${mergedSnapshots.length} belief snapshots)`,
      );

      writeRunState('completed', committedRounds);
      this.logger.log(`Simulation ${config.simulationId} completed successfully`);
      return { success: true, message: 'Simulation completed successfully' };
    } catch (error: any) {
      this.logger.error(`Simulation ${config.simulationId} failed: ${error.message}`, error.stack);
      writeRunState(config.signal?.aborted ? 'cancelled' : 'failed', committedRounds, error.message);
      return { success: false, message: error.message };
    } finally {
      for (const platform of Object.values(platforms)) {
        await platform.channel.writeToReceiveQueue([null, null, 'exit']).catch(() => undefined);
      }
      await Promise.allSettled(platformTasks);
    }
  }

  /** 最近私信(仅收发双方可见)——轮首渲染进 agent 观察区;旧库无 dm 表时静默跳过。 */
  private renderRecentDms(dbCursor: Database.Database | undefined, agentId: number): string {
    if (!dbCursor) return '';
    try {
      const rows = dbCursor.prepare(
        'SELECT d.sender_id, d.content, su.name AS sender_name, ru.name AS receiver_name ' +
        'FROM dm d JOIN user su ON su.user_id = d.sender_id JOIN user ru ON ru.user_id = d.receiver_id ' +
        'WHERE d.sender_id = ? OR d.receiver_id = ? ORDER BY d.dm_id DESC LIMIT 10',
      ).all(agentId, agentId) as Array<{ sender_id: number; content: string; sender_name: string; receiver_name: string }>;
      if (rows.length === 0) return '';
      const lines = rows.reverse().map((row) =>
        row.sender_id === agentId
          ? `- 你 → ${row.receiver_name}: ${String(row.content).slice(0, 160)}`
          : `- ${row.sender_name} → 你: ${String(row.content).slice(0, 160)}`,
      );
      return `## 私信(仅你与对方可见,绝不公开)\n${lines.join('\n')}`;
    } catch {
      return '';
    }
  }

  /** 私信台账导出(trajectory.dm_log——写作管线「暗线」素材源);旧库无表输出空。 */
  private exportDmLogs(platforms: Record<string, any>, names: ReadonlyArray<string>): Record<string, unknown[]> {
    const out: Record<string, unknown[]> = {};
    for (const name of names) {
      const dbCursor = platforms[name]?.dbCursor as Database.Database | undefined;
      if (!dbCursor) continue;
      try {
        out[name] = dbCursor.prepare(
          'SELECT d.dm_id, su.name AS sender, ru.name AS receiver, d.content, d.created_at ' +
          'FROM dm d JOIN user su ON su.user_id = d.sender_id JOIN user ru ON ru.user_id = d.receiver_id ' +
          'ORDER BY d.dm_id',
        ).all();
      } catch {
        out[name] = [];
      }
    }
    return out;
  }

  private collectActions(
    platform: string,
    roundNum: number,
    agents: SocialAgent[],
    dbCursor?: Database.Database,
    config?: SimulationRunConfig,
  ): Array<Record<string, unknown>> {
    return agents.map((agent) => {
      const lastAction = agent.lastAction;
      const actionType = lastAction?.toolName || 'do_nothing';
      const actionArgs: Record<string, unknown> = lastAction?.args ? { ...lastAction.args } : {};
      // 发帖动作:把平台返回的 post_id 回填进 args——前端贴吧聚合按帖子分组
      // 需要帖子有 id(LLM 发帖 args 只有 content,post_id 在动作结果里)。
      if (actionType === 'create_post' && lastAction?.result) {
        const result = lastAction.result as { post_id?: unknown };
        if (result?.post_id !== undefined && result.post_id !== null) {
          actionArgs.post_id = Number(result.post_id);
        }
      }
      // 回帖/引用/转发动作:把被回复的原帖(作者+内容)附到 action_args——
      // 前端对话流能显示「@作者:原帖内容」引用块,否则只有评论正文没有上下文。
      if (dbCursor && (actionType === 'create_comment' || actionType === 'quote_post' || actionType === 'repost')) {
        const postId = Number(actionArgs.post_id ?? actionArgs.target_post_id ?? -1);
        if (Number.isFinite(postId) && postId > 0) {
          try {
            const original = dbCursor
              .prepare(
                'SELECT p.post_id, p.content, u.name AS author_name, u.user_name AS author_username FROM post p JOIN user u ON u.user_id = p.user_id WHERE p.post_id = ?',
              )
              .get(postId) as { post_id: number; content: string; author_name: string; author_username: string } | undefined;
            if (original) {
              actionArgs.post_author_name = original.author_name || original.author_username;
              actionArgs.post_content = original.content;
            }
          } catch {
            // 原帖查询失败不影响动作本身。
          }
        }
      }
      const actor = config?.agentConfigs.find(item => Number(item.agent_id || 0) === agent.agentId);
      const speech = typeof actionArgs.content === 'string' ? actionArgs.content : typeof actionArgs.quote_content === 'string' ? actionArgs.quote_content : undefined;
      const annotation = actionArgs.performance && typeof actionArgs.performance === 'object' ? actionArgs.performance as Record<string, unknown> : {};
      const material = speech ? normalizeSimulationMaterial({ scene: annotation.scene, purpose: annotation.purpose, beats: annotation.beats }, {
        dialogue: speech, scene: config?.materialContext?.scene,
        character: { name: agent.userInfo.name, ...(typeof actor?.agent_uid === 'string' ? { uid: actor.agent_uid } : {}),
          ...(typeof actionArgs.target === 'string' ? { targets: [actionArgs.target] } : typeof actionArgs.post_author_name === 'string' ? { targets: [actionArgs.post_author_name] } : {}) },
        source: { ...(config?.bookId ? { bookId: config.bookId } : {}), ...(config ? { runId: config.simulationId } : {}),
          ...(config?.materialContext?.chapter !== undefined ? { chapter: config.materialContext.chapter } : {}),
          ...(config?.materialContext?.stage ? { stage: config.materialContext.stage } : {}),
          round: roundNum, platform, actionType, recordedAt: new Date().toISOString(),
          ...(actionType === 'create_post' && typeof actionArgs.post_id === 'number' ? { postId: actionArgs.post_id } : {}),
          ...(actionType !== 'create_post' && typeof actionArgs.post_id === 'number' ? { replyToPostId: actionArgs.post_id } : {}) },
      }) : undefined;
      return {
        agent_id: agent.agentId,
        agent_name: agent.userInfo.name,
        ...(typeof actor?.agent_uid === 'string' ? { agent_uid: actor.agent_uid } : {}),
        action_type: actionType,
        action_args: actionArgs,
        action_result: lastAction?.result || null,
        round: roundNum,
        platform,
        ...(material ? { material } : {}),
      };
    });
  }
}
