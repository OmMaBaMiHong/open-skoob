/**
 * GossipPerception — Gossip 式局部感知
 *
 * 替代全量广播，每个 agent 只感知局部信息。
 * 信息按关系图邻域逐跳扩散，每跳衰减。
 *
 * 双重收益：
 * - 技术侧：解决上下文爆炸
 * - 叙事侧：制造信息不对称 → 剧情张力
 *
 * 参考：EvoX 蜂群实验（70.7% vs 单上下文 26.3%）
 */

import type { AgentGraph } from '../agent/agent-graph.js';
import type { SimulationEvent } from './event-store.js';

// ── 感知模型 ──

export interface PerceivedEvent {
  readonly event: SimulationEvent;
  readonly distance: number;         // 传播跳数（0=自己，1=邻居，2=邻居的邻居）
  readonly fidelity: number;         // 信息保真度（每跳衰减）
  readonly source: number;           // 信息来源 agent
  readonly isRumor: boolean;         // 是否为传闻（高跳数低保真）
}

export interface AgentPerception {
  readonly agentId: number;
  readonly round: number;
  readonly events: ReadonlyArray<PerceivedEvent>;
  readonly confidence: Map<string, number>;  // 对每个事实的置信度
}

// ── 配置 ──

export interface GossipConfig {
  /** 最大传播跳数 */
  readonly maxHops: number;
  /** 基础保真度（第一跳） */
  readonly baseFidelity: number;
  /** 每跳衰减系数 */
  readonly decayPerHop: number;
  /** 关系强度对保真度的影响 */
  readonly relationshipBoost: number;
  /** 高跳数阈值（超过此跳数变为传闻） */
  readonly rumorThreshold: number;
  /** 事件强度阈值（低于此强度不传播） */
  readonly intensityThreshold: number;
}

const DEFAULT_CONFIG: GossipConfig = {
  maxHops: 3,
  baseFidelity: 0.8,
  decayPerHop: 0.3,
  relationshipBoost: 0.2,
  rumorThreshold: 3,
  intensityThreshold: 0.2,
};

// ── GossipPerception ──

export class GossipPerception {
  private readonly config: GossipConfig;

  constructor(config: Partial<GossipConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 计算指定 agent 在指定轮次的感知
   */
  computePerception(
    agentId: number,
    round: number,
    events: ReadonlyArray<SimulationEvent>,
    graph: AgentGraph,
  ): AgentPerception {
    const roundEvents = events.filter((e) => e.round === round);
    const perceived: PerceivedEvent[] = [];
    const confidence = new Map<string, number>();

    for (const event of roundEvents) {
      const perceivedEvent = this.perceiveEvent(agentId, event, graph);
      if (perceivedEvent) {
        perceived.push(perceivedEvent);

        // 更新置信度
        const topic = event.payload.topic as string | undefined;
        if (topic) {
          const current = confidence.get(topic) ?? 0;
          confidence.set(topic, Math.max(current, perceivedEvent.fidelity));
        }
      }
    }

    return {
      agentId,
      round,
      events: perceived,
      confidence,
    };
  }

  /**
   * 计算指定 agent 对单个事件的感知
   */
  private perceiveEvent(
    agentId: number,
    event: SimulationEvent,
    graph: AgentGraph,
  ): PerceivedEvent | null {
    // 自己参与的事件：完整感知
    if (event.actor === agentId || event.targets.includes(agentId)) {
      return {
        event,
        distance: 0,
        fidelity: 1.0,
        source: agentId,
        isRumor: false,
      };
    }

    // 检查事件强度是否达到传播阈值
    if (event.intensity < this.config.intensityThreshold) {
      return null;
    }

    // 通过 gossip 传播计算感知
    return this.gossipSpread(agentId, event, graph);
  }

  /**
   * Gossip 传播算法
   *
   * 1. 事件发生时，只通知直接邻居
   * 2. 邻居按关系强度决定是否继续传播
   * 3. 每跳信息衰减（细节丢失，只保留核心事实）
   * 4. 关系越强，信息越完整
   */
  private gossipSpread(
    agentId: number,
    event: SimulationEvent,
    graph: AgentGraph,
  ): PerceivedEvent | null {
    // BFS 搜索从事件 actor 到目标 agent 的最短路径
    const visited = new Set<number>();
    const queue: Array<{ agent: number; distance: number; fidelity: number; source: number }> = [];

    // 初始化：事件 actor 的邻居
    const actorNeighbors = graph.getNeighbors(event.actor);
    for (const neighbor of actorNeighbors) {
      if (neighbor === agentId) {
        // 目标 agent 是事件 actor 的邻居 → 第一跳
        const fidelity = this.computeFidelity(1, event.intensity);
        return { event, distance: 1, fidelity, source: event.actor, isRumor: false };
      }
      if (!visited.has(neighbor)) {
        visited.add(neighbor);
        queue.push({
          agent: neighbor,
          distance: 1,
          fidelity: this.config.baseFidelity,
          source: event.actor,
        });
      }
    }

    // BFS 搜索
    while (queue.length > 0) {
      const current = queue.shift()!;

      // 超过最大跳数，停止传播
      if (current.distance >= this.config.maxHops) {
        continue;
      }

      // 高跳数事件需要更高强度才能继续传播
      if (current.distance >= 2 && event.intensity < 0.6) {
        continue;
      }

      const neighbors = graph.getNeighbors(current.agent);
      for (const neighbor of neighbors) {
        if (neighbor === agentId) {
          // 找到目标 agent
          const distance = current.distance + 1;
          const fidelity = this.computeFidelity(distance, event.intensity);
          const isRumor = distance >= this.config.rumorThreshold;
          return { event, distance, fidelity, source: current.agent, isRumor };
        }
        if (!visited.has(neighbor)) {
          visited.add(neighbor);
          queue.push({
            agent: neighbor,
            distance: current.distance + 1,
            fidelity: current.fidelity - this.config.decayPerHop,
            source: current.agent,
          });
        }
      }
    }

    // 无法通过 gossip 传播到目标 agent
    return null;
  }

  /**
   * 计算信息保真度
   *
   * @param distance 传播跳数
   * @param intensity 事件强度
   */
  private computeFidelity(distance: number, intensity: number): number {
    // 基础保真度随距离衰减
    let fidelity = this.config.baseFidelity - (distance - 1) * this.config.decayPerHop;

    // 高强度事件衰减更慢
    fidelity += intensity * 0.1;

    // 保真度范围 [0.1, 1.0]
    return Math.max(0.1, Math.min(1.0, fidelity));
  }

  /**
   * 将感知转换为 agent 可消费的文本
   *
   * 不同保真度的事件以不同方式呈现：
   * - 保真度 > 0.8：完整信息
   * - 保真度 0.5-0.8：核心事实，细节丢失
   * - 保真度 < 0.5：传闻，可能失真
   */
  perceptionToText(perception: AgentPerception): string {
    if (perception.events.length === 0) return '';

    const lines: string[] = ['[你感知到的事件]'];

    for (const pe of perception.events) {
      const event = pe.event;
      let line: string;

      if (pe.distance === 0) {
        // 自己参与的事件
        line = `[直接] Agent ${event.actor} ${event.action}`;
        if (event.payload.content) {
          line += `: ${String(event.payload.content).slice(0, 100)}`;
        }
      } else if (pe.fidelity > 0.8) {
        // 高保真：完整信息
        line = `[听说] Agent ${event.actor} ${event.action}`;
        if (event.payload.content) {
          line += `: ${String(event.payload.content).slice(0, 80)}`;
        }
        line += `（来源: Agent ${pe.source}，保真度: ${(pe.fidelity * 100).toFixed(0)}%）`;
      } else if (pe.fidelity > 0.5) {
        // 中等保真：核心事实
        line = `[传闻] Agent ${event.actor} ${event.action}`;
        if (event.payload.topic) {
          line += `（关于: ${event.payload.topic}）`;
        }
        line += `（来源: Agent ${pe.source}，保真度: ${(pe.fidelity * 100).toFixed(0)}%）`;
      } else {
        // 低保真：传闻，可能失真
        line = `[谣言] 听说 Agent ${event.actor} ${event.action}`;
        if (event.payload.topic) {
          line += `（关于: ${event.payload.topic}）`;
        }
        line += `（来源不明，可信度低）`;
      }

      lines.push(line);
    }

    return lines.join('\n');
  }

  /**
   * 生成信息不对称报告（用于调试）
   *
   * 展示同一事件被不同 agent 感知的差异
   */
  generateAsymmetryReport(
    event: SimulationEvent,
    perceptions: ReadonlyArray<AgentPerception>,
  ): string {
    const lines: string[] = [`[信息不对称报告] Event ${event.id}`];
    lines.push(`事件: Agent ${event.actor} ${event.action}（强度: ${event.intensity}）`);
    lines.push('');

    for (const p of perceptions) {
      const pe = p.events.find((e) => e.event.id === event.id);
      if (pe) {
        lines.push(`Agent ${p.agentId}: 距离=${pe.distance}, 保真度=${(pe.fidelity * 100).toFixed(0)}%, 传闻=${pe.isRumor}`);
      } else {
        lines.push(`Agent ${p.agentId}: 未感知`);
      }
    }

    return lines.join('\n');
  }
}
