/**
 * EventMerger — 程序化事件合并
 *
 * 按规则合并事件，输出结构化摘要（非自然语言）。
 * 替代 LLM 转述，避免信息丢失（EvoX 实验：LLM 转述丢失 44% 信息）。
 *
 * 合并规则：
 * 1. 同类型事件聚合（如多个 like_post → "N 个点赞"）
 * 2. 冲突事件标记（如 A 支持 vs B 反对）
 * 3. 趋势计算（如某话题讨论热度上升/下降）
 */

import type { SimulationEvent, EventType } from './event-store.js';

// ── 合并结果 ──

export interface MergedEvent {
  readonly round: number;
  readonly summary: string;        // 一句话摘要
  readonly details: ReadonlyArray<SimulationEvent>;
  readonly trend?: 'escalating' | 'stable' | 'resolving';
  readonly involvedAgents: ReadonlyArray<number>;
  readonly type: EventType;
}

export interface RoundSummary {
  readonly round: number;
  readonly summaries: ReadonlyArray<MergedEvent>;
  readonly totalEvents: number;
  readonly topTopics: ReadonlyArray<string>;
  readonly conflictCount: number;
  readonly dominantStance?: string;
}

// ── EventMerger ──

export class EventMerger {
  // 立场关键词（中英文）
  private static readonly STANCE_KEYWORDS: Record<string, ReadonlyArray<string>> = {
    support: ['support', 'agree', 'endorse', '赞同', '支持', '拥护', '同意', '认可'],
    oppose: ['oppose', 'disagree', 'reject', '反对', '抵制', '抗议', '不同意', '批评'],
    neutral: ['neutral', 'observe', '中立', '观望', '关注'],
  };

  /**
   * 合并指定轮次的事件
   */
  mergeRound(events: ReadonlyArray<SimulationEvent>, round: number): RoundSummary {
    const roundEvents = events.filter((e) => e.round === round);
    if (roundEvents.length === 0) {
      return { round, summaries: [], totalEvents: 0, topTopics: [], conflictCount: 0 };
    }

    // 按类型分组
    const byType = this.groupByType(roundEvents);

    // 合并各类型事件
    const summaries: MergedEvent[] = [];
    for (const [type, typeEvents] of byType.entries()) {
      summaries.push(...this.mergeTypedEvents(typeEvents, type));
    }

    // 提取热门话题
    const topTopics = this.extractTopTopics(roundEvents);

    // 计算冲突数量
    const conflictCount = this.countConflicts(roundEvents);

    // 计算主导立场
    const dominantStance = this.computeDominantStance(roundEvents);

    return {
      round,
      summaries,
      totalEvents: roundEvents.length,
      topTopics,
      conflictCount,
      dominantStance,
    };
  }

  /**
   * 合并多个轮次的事件（用于历史摘要）
   */
  mergeRounds(
    events: ReadonlyArray<SimulationEvent>,
    rounds: ReadonlyArray<number>,
  ): MergedEvent[] {
    const selectedEvents = events.filter((e) => rounds.includes(e.round));
    if (selectedEvents.length === 0) return [];

    // 按轮次分组后合并
    const byRound = new Map<number, SimulationEvent[]>();
    for (const e of selectedEvents) {
      const list = byRound.get(e.round) ?? [];
      list.push(e);
      byRound.set(e.round, list);
    }

    const merged: MergedEvent[] = [];
    for (const [round, roundEvents] of byRound.entries()) {
      const byType = this.groupByType(roundEvents);
      for (const [type, typeEvents] of byType.entries()) {
        merged.push(...this.mergeTypedEvents(typeEvents, type));
      }
    }

    return merged;
  }

  // ── 内部方法 ──

  private groupByType(events: ReadonlyArray<SimulationEvent>): Map<EventType, SimulationEvent[]> {
    const map = new Map<EventType, SimulationEvent[]>();
    for (const e of events) {
      const list = map.get(e.type) ?? [];
      list.push(e);
      map.set(e.type, list);
    }
    return map;
  }

  private mergeTypedEvents(events: SimulationEvent[], type: EventType): MergedEvent[] {
    // 按动作类型进一步分组
    const byAction = new Map<string, SimulationEvent[]>();
    for (const e of events) {
      const list = byAction.get(e.action) ?? [];
      list.push(e);
      byAction.set(e.action, list);
    }

    const merged: MergedEvent[] = [];
    for (const [action, actionEvents] of byAction.entries()) {
      const involvedAgents = [...new Set(actionEvents.map((e) => e.actor))];
      const avgIntensity = actionEvents.reduce((sum, e) => sum + e.intensity, 0) / actionEvents.length;

      // 计算趋势
      const trend = this.computeTrend(actionEvents);

      // 生成摘要
      const summary = this.generateSummary(action, actionEvents, avgIntensity);

      merged.push({
        round: actionEvents[0]!.round,
        summary,
        details: actionEvents,
        trend,
        involvedAgents,
        type,
      });
    }

    return merged;
  }

  private generateSummary(
    action: string,
    events: SimulationEvent[],
    avgIntensity: number,
  ): string {
    const count = events.length;
    const agents = [...new Set(events.map((e) => e.actor))];

    // 动作类型 → 中文描述
    const actionLabels: Record<string, string> = {
      create_post: '发帖',
      create_comment: '评论',
      like_post: '点赞',
      repost: '转发',
      follow: '关注',
      quote_post: '引用',
      dislike_post: '踩',
      mute: '屏蔽',
      search_posts: '搜索',
      trend: '查看趋势',
      refresh: '刷新',
      do_nothing: '无动作',
    };

    const label = actionLabels[action] ?? action;

    if (count === 1) {
      return `Agent ${agents[0]} ${label}（强度 ${avgIntensity.toFixed(1)}）`;
    }

    // 多个事件聚合
    const agentStr = agents.length <= 3
      ? agents.join(', ')
      : `${agents.slice(0, 3).join(', ')} 等 ${agents.length} 人`;

    return `${count} 次${label}（${agentStr}，平均强度 ${avgIntensity.toFixed(1)}）`;
  }

  private computeTrend(events: SimulationEvent[]): 'escalating' | 'stable' | 'resolving' {
    if (events.length < 2) return 'stable';

    // 按时间排序后分析强度变化
    const sorted = [...events].sort((a, b) => a.timestamp - b.timestamp);
    const firstHalf = sorted.slice(0, Math.floor(sorted.length / 2));
    const secondHalf = sorted.slice(Math.floor(sorted.length / 2));

    const firstAvg = firstHalf.reduce((sum, e) => sum + e.intensity, 0) / firstHalf.length;
    const secondAvg = secondHalf.reduce((sum, e) => sum + e.intensity, 0) / secondHalf.length;

    if (secondAvg > firstAvg + 0.1) return 'escalating';
    if (secondAvg < firstAvg - 0.1) return 'resolving';
    return 'stable';
  }

  private extractTopTopics(events: ReadonlyArray<SimulationEvent>): string[] {
    const topicCounts = new Map<string, number>();
    for (const e of events) {
      const topic = e.payload.topic as string | undefined;
      if (topic) {
        topicCounts.set(topic, (topicCounts.get(topic) ?? 0) + 1);
      }
    }
    return [...topicCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([topic]) => topic);
  }

  private countConflicts(events: ReadonlyArray<SimulationEvent>): number {
    // 检测对立立场的事件
    let conflicts = 0;
    const stanceEvents = events.filter((e) => e.payload.stance);
    for (let i = 0; i < stanceEvents.length; i++) {
      for (let j = i + 1; j < stanceEvents.length; j++) {
        const a = stanceEvents[i]!;
        const b = stanceEvents[j]!;
        if (a.payload.topic === b.payload.topic && a.payload.stance !== b.payload.stance) {
          conflicts++;
        }
      }
    }
    return conflicts;
  }

  private computeDominantStance(events: ReadonlyArray<SimulationEvent>): string | undefined {
    const stanceCounts = new Map<string, number>();
    for (const e of events) {
      const stance = e.payload.stance as string | undefined;
      if (stance) {
        stanceCounts.set(stance, (stanceCounts.get(stance) ?? 0) + 1);
      }
    }
    if (stanceCounts.size === 0) return undefined;
    return [...stanceCounts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  }

  // ── 立场检测（中英文）──

  static detectStance(text: string): 'support' | 'oppose' | 'neutral' {
    const lower = text.toLowerCase();
    for (const [stance, keywords] of Object.entries(this.STANCE_KEYWORDS)) {
      for (const kw of keywords) {
        if (lower.includes(kw)) return stance as 'support' | 'oppose' | 'neutral';
      }
    }
    return 'neutral';
  }
}
