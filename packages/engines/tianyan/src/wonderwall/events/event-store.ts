/**
 * EventStore — 结构化事件落库
 *
 * 替代自然语言描述，事件以结构化 JSON 形式存储。
 * 支持按 agent / 类型 / 可见性查询。
 * 事件持久化到磁盘（JSONL 格式）。
 *
 * 参考：EvoX 实验——结构化落库 + 程序合并 >> NL 转述（70.7% vs 38.5%）
 */

import * as fs from 'fs';
import * as path from 'path';

// ── 事件类型 ──

export type EventType = 'action' | 'emergence' | 'interaction' | 'market' | 'stance_change';
export type EventVisibility = 'public' | 'faction' | 'private';

export interface SimulationEvent {
  readonly id: string;
  readonly round: number;
  readonly type: EventType;
  readonly actor: number;          // agent id
  readonly action: string;         // 动作类型
  readonly targets: ReadonlyArray<number>;  // 目标 agent ids
  readonly payload: Record<string, unknown>;  // 结构化数据
  readonly visibility: EventVisibility;
  readonly intensity: number;      // 0-1，影响 gossip 传播距离
  readonly timestamp: number;
  readonly platform?: string;      // 来源平台
}

// ── 查询过滤器 ──

export interface EventFilter {
  readonly round?: number;
  readonly roundRange?: { start: number; end: number };
  readonly agentId?: number;
  readonly type?: EventType;
  readonly visibility?: EventVisibility;
  readonly minIntensity?: number;
  readonly involvedAgent?: number;  // 参与事件的 agent（actor 或 target）
}

// ── EventStore ──

export class EventStore {
  private events: SimulationEvent[] = [];
  private readonly persistPath?: string;

  constructor(simulationDir?: string) {
    if (simulationDir) {
      this.persistPath = path.join(simulationDir, 'events.jsonl');
    }
  }

  // ── 写入 ──

  addEvent(event: SimulationEvent): void {
    this.events.push(event);
    this.persist(event);
  }

  addEvents(events: ReadonlyArray<SimulationEvent>): void {
    for (const e of events) {
      this.events.push(e);
      this.persist(e);
    }
  }

  // ── 查询 ──

  query(filter: EventFilter): SimulationEvent[] {
    return this.events.filter((e) => this.matches(e, filter));
  }

  /** 获取指定轮次的所有事件 */
  getRound(round: number): SimulationEvent[] {
    return this.events.filter((e) => e.round === round);
  }

  /** 获取 agent 参与的所有事件 */
  getAgentEvents(agentId: number): SimulationEvent[] {
    return this.events.filter((e) => e.actor === agentId || e.targets.includes(agentId));
  }

  /** 获取两个 agent 之间的交互事件 */
  getInteractionEvents(agentA: number, agentB: number): SimulationEvent[] {
    return this.events.filter((e) =>
      (e.actor === agentA && e.targets.includes(agentB)) ||
      (e.actor === agentB && e.targets.includes(agentA))
    );
  }

  /** 获取所有事件（按轮次排序） */
  getAll(): SimulationEvent[] {
    return [...this.events].sort((a, b) => a.round - b.round);
  }

  /** 获取事件总数 */
  get size(): number {
    return this.events.length;
  }

  // ── 统计 ──

  /** 按类型统计事件数量 */
  countByType(): Record<EventType, number> {
    const counts: Record<string, number> = {};
    for (const e of this.events) {
      counts[e.type] = (counts[e.type] ?? 0) + 1;
    }
    return counts as Record<EventType, number>;
  }

  /** 按轮次统计事件数量 */
  countByRound(): Map<number, number> {
    const counts = new Map<number, number>();
    for (const e of this.events) {
      counts.set(e.round, (counts.get(e.round) ?? 0) + 1);
    }
    return counts;
  }

  // ── 持久化 ──

  private persist(event: SimulationEvent): void {
    if (!this.persistPath) return;
    try {
      fs.appendFileSync(this.persistPath, JSON.stringify(event) + '\n', 'utf-8');
    } catch {
      // 持久化失败不中断仿真
    }
  }

  // ── 内部 ──

  private matches(event: SimulationEvent, filter: EventFilter): boolean {
    if (filter.round !== undefined && event.round !== filter.round) return false;
    if (filter.roundRange && (event.round < filter.roundRange.start || event.round > filter.roundRange.end)) return false;
    if (filter.agentId !== undefined && event.actor !== filter.agentId) return false;
    if (filter.type !== undefined && event.type !== filter.type) return false;
    if (filter.visibility !== undefined && event.visibility !== filter.visibility) return false;
    if (filter.minIntensity !== undefined && event.intensity < filter.minIntensity) return false;
    if (filter.involvedAgent !== undefined && event.actor !== filter.involvedAgent && !event.targets.includes(filter.involvedAgent)) return false;
    return true;
  }
}

// ── 辅助函数：从仿真动作创建结构化事件 ──

export function actionToEvent(
  action: Record<string, unknown>,
  round: number,
  platform?: string,
): SimulationEvent {
  const agentId = Number(action.agent_id ?? 0);
  const args = (action.action_args ?? {}) as Record<string, unknown>;
  const targets: number[] = [];

  // 提取目标 agent
  if (Array.isArray(args.target_ids)) {
    targets.push(...args.target_ids.map(Number));
  }
  if (typeof args.target === 'string') {
    const tid = Number(args.target);
    if (!isNaN(tid)) targets.push(tid);
  }

  // 计算事件强度（基于动作类型）
  const intensity = computeIntensity(String(action.action_type ?? ''), args);

  // 确定可见性
  const visibility: EventVisibility = args.visibility as EventVisibility ?? 'public';

  return {
    id: `evt-${round}-${agentId}-${Date.now()}`,
    round,
    type: 'action',
    actor: agentId,
    action: String(action.action_type ?? ''),
    targets,
    payload: {
      platform,
      content: typeof args.content === 'string' ? args.content : undefined,
      stance: typeof args.stance === 'string' ? args.stance : undefined,
      topic: typeof args.topic === 'string' ? args.topic : undefined,
      ...args,
    },
    visibility,
    intensity,
    timestamp: Date.now(),
    platform,
  };
}

function computeIntensity(actionType: string, args: Record<string, unknown>): number {
  // 不同动作类型的基础强度
  const baseIntensity: Record<string, number> = {
    create_post: 0.6,
    create_comment: 0.4,
    like_post: 0.2,
    repost: 0.5,
    follow: 0.3,
    do_nothing: 0,
    quote_post: 0.5,
    search_posts: 0.1,
    trend: 0.1,
    refresh: 0.1,
    mute: 0.4,
    dislike_post: 0.3,
    like_comment: 0.2,
    dislike_comment: 0.3,
    search_user: 0.1,
  };
  let intensity = baseIntensity[actionType] ?? 0.3;

  // 内容长度放大系数（长帖 = 高强度）
  const content = String(args.content ?? '');
  if (content.length > 200) intensity = Math.min(1, intensity + 0.1);
  if (content.length > 500) intensity = Math.min(1, intensity + 0.1);

  return intensity;
}
