/**
 * WonderwallEnv — the main simulation environment that orchestrates agents.
 * Translated from wonderwall/environment/env.py
 */
import * as pLimitModule from 'p-limit';
import type { Limit as PLimit } from 'p-limit';
const pLimit = pLimitModule.default as unknown as (concurrency: number) => PLimit;
import { Channel } from '../platform/channel.js';
import { AgentGraph } from '../agent/agent-graph.js';
import { SocialAgent } from '../agent/social-agent.js';
import { BasePlatform, SimulationConfig } from '../simulations/base.js';
import { ManualAction, LLMAction } from './env-action.js';
import { BeliefState } from '../agent/belief-state.js';
import { RoundAnalyzer, SimulationTrajectory } from '../agent/round-analyzer.js';

export class WonderwallEnv {
  agentGraph: AgentGraph;
  platform: BasePlatform;
  channel: Channel;
  platformType: string | null = null;
  simulation?: SimulationConfig;

  // ── RoundAnalyzer 集成（可选；设置后每轮 step 结束自动分析）──
  /** 可选的 RoundAnalyzer 实例；设置后 step() 末尾会调用 analyzeRound。 */
  roundAnalyzer?: RoundAnalyzer;
  /** 可选的 trajectory 累积器；与 roundAnalyzer 配套使用。 */
  trajectory?: SimulationTrajectory;
  /** 可选的 agent_id → BeliefState 映射；设置后 step() 会更新 belief。 */
  beliefStates?: Map<number, BeliefState>;
  /** trajectory.json 的输出路径；设置后每轮结束自动写入。 */
  trajectoryPath?: string;
  /** 当前轮次编号（从 0 开始，每次 step 后自增）。 */
  roundNum: number = 0;

  private llmSemaphore: PLimit;
  private platformTask?: Promise<void>;

  constructor(
    agentGraph: AgentGraph,
    platform?: BasePlatform | SimulationConfig | { channel: Channel; running: () => Promise<void>; [key: string]: unknown },
    databasePath?: string,
    // 并发上限:默认 128 会让上百智能体(如本书 104 个画像)同时打满 provider,
    // deepseek 直接 429/超时(每轮全部「LLM returned empty response」)。降到 8,
    // 逐批推进,既守 provider 并发/限流,又让单调用仍吃满各自 120s 超时。
    semaphore = 8,
    simulation?: SimulationConfig,
  ) {
    this.agentGraph = agentGraph;
    this.llmSemaphore = pLimit(semaphore);
    this.simulation = simulation;

    if (simulation) {
      if (!databasePath) {
        throw new Error('databasePath is required when using SimulationConfig');
      }
      this.channel = new Channel();
      this.platform = new simulation.platformCls(databasePath, this.channel, undefined, undefined, ...(Object.values(simulation.platformKwargs || {})));
      this.platformType = null;
      return;
    }

    // Accept any platform with channel + running (duck-typing for social media Platform)
    if (platform && (platform as any).channel) {
      this.platform = platform as unknown as BasePlatform;
      this.channel = (platform as any).channel;
      this.platformType = null;
      return;
    }

    throw new Error('Invalid platform: must provide a platform with channel and running() method');
  }

  async reset(): Promise<void> {
    this.platformTask = this.platform.running();
    // Agent generation is handled by the simulation service
  }

  async step(
    actions: Map<SocialAgent, ManualAction | LLMAction | Array<ManualAction | LLMAction>>,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const roundAbort = new AbortController();
    const roundSignal = signal ? AbortSignal.any([signal, roundAbort.signal]) : roundAbort.signal;
    const allInterview = Array.from(actions.values()).every((action) => {
      const first = Array.isArray(action) ? action[0] : action;
      return first instanceof ManualAction && first.actionType === 'interview';
    });

    if (!allInterview && typeof (this.platform as any).updateRecTable === 'function') {
      await (this.platform as any).updateRecTable();
    }

    const tasks: Promise<unknown>[] = [];
    const degraded: Array<{ agent: SocialAgent; error: unknown }> = [];
    for (const [agent, action] of actions) {
      agent.lastAction = null;
      // One agent's memory and actions must advance in order, even if other
      // agents make decisions concurrently. Abort before releasing its slot.
      tasks.push(this.llmSemaphore(async () => {
        try {
          for (const item of Array.isArray(action) ? action : [action]) {
            roundSignal.throwIfAborted();
            await this.executeAction(agent, item, roundSignal);
          }
        } catch (error) {
          // 单个智能体的决策失败（网关已做格式纠正与瞬时重试）不再作废整轮：
          // 本轮记为未行动，其余智能体照常推进。只有调用方取消与账户/配置类
          // 错误（继续也必然全部失败）才中止整轮。
          if (signal?.aborted || isFatalDecisionError(error)) {
            roundAbort.abort(error);
            throw error;
          }
          agent.lastAction = null;
          degraded.push({ agent, error });
        }
      }));
    }

    await Promise.allSettled(tasks);
    roundSignal.throwIfAborted();
    if (degraded.length > 0) {
      const detail = degraded.map(({ agent, error }) => `${agent.agentId}: ${errorText(error).slice(0, 120)}`).join(' | ');
      // 质量底线：过半智能体失败说明是整体故障（中转站不可用等），宁可报错也不产出一场空仿真。
      if (degraded.length * 2 > actions.size) {
        throw new Error(`仿真第 ${this.roundNum + 1} 轮 ${degraded.length}/${actions.size} 个智能体决策失败，已中止：${errorText(degraded[0]!.error)}`);
      }
      console.warn(`[wonderwall] round ${this.roundNum + 1}: ${degraded.length}/${actions.size} agent decision(s) degraded to no action — ${detail}`);
    }

    // Advance clock
    if (typeof (this.platform as any).tickClock === 'function') {
      (this.platform as any).tickClock();
    }

    // ── RoundAnalyzer 集成：每轮结束后分析本轮动作并更新 belief ──
    if (this.roundAnalyzer && this.beliefStates) {
      const activeAgentIds: number[] = [];
      const actualActions: Array<Record<string, unknown>> = [];
      for (const agent of actions.keys()) {
        activeAgentIds.push(agent.agentId);
        // 将 SocialAgent.lastAction 转换为 analyzeRound 期望的动作字典格式
        const lastAction = (agent as unknown as { lastAction: { toolName: string; args: Record<string, unknown> } | null }).lastAction;
        if (lastAction) {
          actualActions.push({
            agent_id: agent.agentId,
            action_type: lastAction.toolName,
            action_args: lastAction.args ?? {},
          });
        }
      }

      // 调用 RoundAnalyzer.analyzeRound（内部会真正调用 BeliefState.updateFromRound）
      const snapshot = this.roundAnalyzer.analyzeRound(
        this.platform.dbPath,
        this.beliefStates,
        activeAgentIds,
        this.roundNum,
        actualActions,
      );

      // 累积到 trajectory
      if (this.trajectory) {
        this.trajectory.addSnapshot(snapshot);
        // 若配置了输出路径，每轮结束即写入 trajectory.json
        if (this.trajectoryPath) {
          try {
            this.trajectory.save(this.trajectoryPath);
          } catch {
            // 写入失败不应中断仿真
          }
        }
      }
      // 对齐 MiroShark inject_belief_context:每轮把"信念 + 世界状态反馈"注入每个 agent 的
      // 环境观察上下文(extraObservationContext)——下一轮发言感知"世界发生了什么/谁回应了我/
      // 关系变化",剧情动态推进(不机械重复)。
      for (const [agentId, belief] of this.beliefStates) {
        const target = activeAgentIds.includes(agentId)
          ? Array.from(actions.keys()).find((a) => a.agentId === agentId)
          : undefined;
        if (!target) continue;
        try {
          const beliefText = belief.toPromptText();
          const feedback = this.roundAnalyzer.generateAgentFeedback(snapshot, agentId, belief);
          const combined = [beliefText, feedback].filter((t) => t?.trim()).join("\n\n");
          if (combined.trim()) {
            (target.environment as { extraObservationContext?: string }).extraObservationContext = combined.trim();
          }
        } catch {
          // 注入失败不影响仿真主流程。
        }
      }
    }

    this.roundNum += 1;
  }

  private async executeAction(agent: SocialAgent, action: ManualAction | LLMAction, signal: AbortSignal): Promise<unknown> {
    if (action instanceof LLMAction) {
      return agent.performActionByLLM(signal);
    }

    if (action.actionType === 'interview') {
      const prompt = String(action.actionArgs.prompt || '');
      return agent.performInterview(prompt, signal);
    }

    const result = await agent.performActionByData(action.actionType, action.actionArgs);
    agent.lastAction = { toolName: action.actionType, args: action.actionArgs, result };
    return result;
  }

  async close(): Promise<void> {
    try {
      await this.channel.writeToReceiveQueue([null, null, 'exit']);
    } catch {
      await this.channel.writeToReceiveQueue([null, null, 'exit']);
    }
    if (this.platformTask) {
      await this.platformTask;
    }
  }
}

/**
 * Factory function — creates a WonderwallEnv from the given arguments.
 * Replaces wonderwall/environment/make.py
 */
export function make(
  agentGraph: AgentGraph,
  platform?: BasePlatform | SimulationConfig,
  databasePath?: string,
  semaphore?: number,
  simulation?: SimulationConfig,
): WonderwallEnv {
  return new WonderwallEnv(agentGraph, platform, databasePath, semaphore, simulation);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 账户/鉴权/配置类错误：重试或跳过都无济于事，必须中止并如实报给用户。 */
export function isFatalDecisionError(error: unknown): boolean {
  const text = errorText(error);
  return /\b(401|402|403|404)\b|insufficient|billing|quota|monthly usage limit|not supported|unauthori[sz]ed|forbidden|余额不足|额度|无权/i.test(text);
}
