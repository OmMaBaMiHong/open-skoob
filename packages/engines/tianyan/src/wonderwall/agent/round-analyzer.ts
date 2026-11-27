/**
 * Round Analyzer — 聚合每轮指标并为 agent 生成反馈。
 * 1:1 翻译自 Python wonderwall/social_agent/round_analyzer.py
 *
 * 每轮仿真结束后，analyzer 会：
 * 1. 查询该轮动作对应的 SQLite trace/post 表
 * 2. 为每个 agent 计算 belief 更新
 * 3. 生成 per-agent 反馈文本（自己帖子的互动、社区立场变化）
 * 4. 生成世界状态摘要（情绪分布、病毒式内容）
 * 5. 将快照累积到 SimulationTrajectory 中供 report agent 使用
 *
 * 此逻辑运行在仿真脚本中，而非 WonderwallEnv 内部，保持上游框架不被触碰。
 */

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { BeliefState } from './belief-state.js';
import type { HarvestPath } from '../novel/outline-engine.js';

// ---------------------------------------------------------------------------
// RoundSnapshot — 一轮仿真后捕获的状态（对应 Python dataclass）
// ---------------------------------------------------------------------------

/** 捕获一轮仿真后的状态快照。1:1 翻译自 Python RoundSnapshot。 */
export class RoundSnapshot {
  roundNum: number;
  timestamp: string = '';
  totalPostsCreated: number = 0;
  totalEngagements: number = 0;
  activeAgentCount: number = 0;
  /** agent_id → {topic → position} */
  beliefPositions: Map<number, Record<string, number>> = new Map();
  /** agent_id → {topic → delta} */
  beliefDeltas: Map<number, Record<string, number>> = new Map();
  /** 病毒式帖子列表 */
  viralPosts: Array<Record<string, unknown>> = [];
  /** topic → 平均情绪 */
  sentimentSummary: Record<string, number> = {};

  constructor(roundNum: number) {
    this.roundNum = roundNum;
  }

  /** 序列化为普通对象（键转为字符串以兼容 JSON）。1:1 翻译自 Python to_dict。 */
  toDict(): Record<string, unknown> {
    const beliefPositions: Record<string, Record<string, number>> = {};
    for (const [k, v] of this.beliefPositions) {
      beliefPositions[String(k)] = v;
    }
    const beliefDeltas: Record<string, Record<string, number>> = {};
    for (const [k, v] of this.beliefDeltas) {
      beliefDeltas[String(k)] = v;
    }
    return {
      round_num: this.roundNum,
      timestamp: this.timestamp,
      total_posts_created: this.totalPostsCreated,
      total_engagements: this.totalEngagements,
      active_agent_count: this.activeAgentCount,
      belief_positions: beliefPositions,
      belief_deltas: beliefDeltas,
      viral_posts: this.viralPosts,
      sentiment_summary: this.sentimentSummary,
    };
  }
}

// ---------------------------------------------------------------------------
// SimulationTrajectory — 累积整轮仿真的快照
// ---------------------------------------------------------------------------

/** 骨架索引伏笔回收条目快照(Phase 4 消费端契约,见计划附录 C)。 */
export interface ForeshadowSnapshot {
  id: string;
  foreshadow_text: string;
  set_round: number;
  payoff_round: number | null;
  status: 'planted' | 'progressing' | 'paid_off' | 'overdue';
}

/** 已消费导演事件历史(Phase 4 消费端契约,见计划附录 C)。 */
export interface ConsumedDirectorEvent {
  id: string;
  event_text: string;
  submitted_at_round: number | null;
  injected_at_round: number | null;
  timestamp: string;
  event_type?: string;
}

/** 累积整轮仿真的快照。1:1 翻译自 Python SimulationTrajectory。 */
export class SimulationTrajectory {
  snapshots: RoundSnapshot[] = [];
  topics: string[] = [];
  /** Task 6 大纲路径(非正史,作者选择写不写正文)。 */
  outlinePaths: HarvestPath[] = [];
  /** 骨架索引伏笔回收条目快照(Phase 4 注入契约,附录 C)。 */
  foreshadows: ForeshadowSnapshot[] = [];
  /** 已消费导演事件历史(Phase 4 注入契约,附录 C)。 */
  directorEvents: ConsumedDirectorEvent[] = [];

  /** 添加一轮快照。1:1 翻译自 Python add_snapshot。 */
  addSnapshot(snapshot: RoundSnapshot): void {
    this.snapshots.push(snapshot);
  }

  /** 保存 trajectory 到 JSON 供 report agent 使用。1:1 翻译自 Python save。 */
  save(savePath: string): void {
    const data = {
      topics: this.topics,
      total_rounds: this.snapshots.length,
      snapshots: this.snapshots.map((s) => s.toDict()),
      belief_trajectories: this._computeTrajectories(),
      opinion_convergence: this._computeConvergence(),
      turning_points: this._findTurningPoints(),
      outline_paths: this.outlinePaths,
      foreshadows: this.foreshadows,
      character_trajectories: this._computeCharacterTrajectories(),
      director_events: this.directorEvents,
    };
    const dir = path.dirname(savePath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(savePath, JSON.stringify(data, null, 2), 'utf-8');
  }

  /** 每 topic 的 belief 轨迹。1:1 翻译自 Python _compute_trajectories。 */
  private _computeTrajectories(): Record<string, Array<Record<string, number>>> {
    const trajectories: Record<string, Array<Record<string, number>>> = {};
    for (const topic of this.topics) {
      const trajectory: Array<Record<string, number>> = [];
      for (const snap of this.snapshots) {
        const positions: number[] = [];
        for (const pos of snap.beliefPositions.values()) {
          if (topic in pos) {
            positions.push(pos[topic] ?? 0.0);
          }
        }
        if (positions.length > 0) {
          const sum = positions.reduce((a, b) => a + b, 0);
          const min = Math.min(...positions);
          const max = Math.max(...positions);
          trajectory.push({
            round: snap.roundNum,
            mean: sum / positions.length,
            min,
            max,
            spread: max - min,
            count: positions.length,
          });
        }
      }
      trajectories[topic] = trajectory;
    }
    return trajectories;
  }

  /**
   * 每 agent 每 topic 的信念轨迹(复用 _computeTrajectories 结构)。
   * Phase 4 注入契约(附录 C):角色信念轨迹 = 事件序列 + 图谱节点引用的输入源。
   * 单 agent 单 topic 在同一轮只有唯一位置,故 mean=min=max=position,spread=0,count=1。
   */
  private _computeCharacterTrajectories(): Record<
    string,
    Record<string, Array<Record<string, number>>>
  > {
    return computeCharacterTrajectories(
      this.snapshots.map((s) => ({
        round_num: s.roundNum,
        belief_positions: Object.fromEntries(
          [...s.beliefPositions.entries()].map(([k, v]) => [String(k), v]),
        ),
      })),
    );
  }

  /** 衡量每个 topic 的观点收敛或发散程度。1:1 翻译自 Python _compute_convergence。 */
  private _computeConvergence(): Record<string, number> {
    const convergence: Record<string, number> = {};
    for (const topic of this.topics) {
      if (this.snapshots.length < 2) {
        convergence[topic] = 0.0;
        continue;
      }

      const firstSnap = this.snapshots[0];
      const lastSnap = this.snapshots[this.snapshots.length - 1];

      const firstPositions: number[] = [];
      for (const p of firstSnap.beliefPositions.values()) {
        if (topic in p) firstPositions.push(p[topic] ?? 0.0);
      }
      const lastPositions: number[] = [];
      for (const p of lastSnap.beliefPositions.values()) {
        if (topic in p) lastPositions.push(p[topic] ?? 0.0);
      }

      if (firstPositions.length > 0 && lastPositions.length > 0) {
        const firstSpread = Math.max(...firstPositions) - Math.min(...firstPositions);
        const lastSpread = Math.max(...lastPositions) - Math.min(...lastPositions);
        // 正值 = 收敛，负值 = 极化
        convergence[topic] = firstSpread - lastSpread;
      } else {
        convergence[topic] = 0.0;
      }
    }
    return convergence;
  }

  /** 找出发生显著 belief 变化的轮次。1:1 翻译自 Python _find_turning_points。 */
  private _findTurningPoints(): Array<Record<string, unknown>> {
    const turningPoints: Array<Record<string, unknown>> = [];
    for (const snap of this.snapshots) {
      for (const [agentId, deltas] of snap.beliefDeltas) {
        for (const [topic, delta] of Object.entries(deltas)) {
          if (Math.abs(delta) > 0.15) {
            // 显著变化阈值
            turningPoints.push({
              round: snap.roundNum,
              agent_id: agentId,
              topic,
              delta: Math.round(delta * 1000) / 1000,
              direction: delta > 0 ? 'toward support' : 'toward opposition',
            });
          }
        }
      }
    }
    // 返回最重要的前 20 个
    turningPoints.sort((a, b) => Math.abs(Number(b.delta)) - Math.abs(Number(a.delta)));
    return turningPoints.slice(0, 20);
  }

  /** 序列化为普通对象。1:1 翻译自 Python to_dict。 */
  toDict(): Record<string, unknown> {
    return {
      topics: this.topics,
      total_rounds: this.snapshots.length,
      snapshots: this.snapshots.map((s) => s.toDict()),
      belief_trajectories: this._computeTrajectories(),
      opinion_convergence: this._computeConvergence(),
      turning_points: this._findTurningPoints(),
      outline_paths: this.outlinePaths,
      foreshadows: this.foreshadows,
      character_trajectories: this._computeCharacterTrajectories(),
      director_events: this.directorEvents,
    };
  }

  /** 序列化为 JSON 字符串。 */
  toJson(): string {
    return JSON.stringify(this.toDict(), null, 2);
  }

  /** 计算仿真质量指标。 */
  getQualityMetrics(): Record<string, unknown> {
    const trajectories = this._computeTrajectories();
    const convergence = this._computeConvergence();
    const turningPoints = this._findTurningPoints();
    return {
      topics: this.topics,
      total_rounds: this.snapshots.length,
      belief_trajectories: trajectories,
      opinion_convergence: convergence,
      turning_points: turningPoints,
    };
  }
}

// ---------------------------------------------------------------------------
// computeCharacterTrajectories — 从合并后的快照字典计算角色级信念轨迹
// ---------------------------------------------------------------------------

/**
 * 从快照(合并后的普通对象形态:round_num + belief_positions)计算角色级信念轨迹。
 * 键为角色 ID(agent_id 字符串),值为 topic → 逐轮位置点序列。
 * Phase 4 注入契约(附录 C):单 agent 单 topic 同一轮唯一位置,mean=min=max,spread=0,count=1。
 */
export function computeCharacterTrajectories(
  snapshots: ReadonlyArray<{
    round_num: number;
    belief_positions: Record<string, Record<string, number>>;
  }>,
): Record<string, Record<string, Array<Record<string, number>>>> {
  const byAgent: Record<string, Record<string, Array<Record<string, number>>>> = {};
  for (const snap of snapshots) {
    for (const [agentKey, positions] of Object.entries(snap.belief_positions ?? {})) {
      const agentTraj = (byAgent[agentKey] ??= {});
      for (const [topic, position] of Object.entries(positions)) {
        const points = (agentTraj[topic] ??= []);
        points.push({
          round: snap.round_num,
          mean: position,
          min: position,
          max: position,
          spread: 0,
          count: 1,
        });
      }
    }
  }
  return byAgent;
}

// ---------------------------------------------------------------------------
// RoundAnalyzer — 分析一轮仿真并产出 belief 更新 + 反馈
// ---------------------------------------------------------------------------

/** 分析一轮仿真并产出 belief 更新 + 反馈。1:1 翻译自 Python RoundAnalyzer。 */
export class RoundAnalyzer {
  topics: string[];

  constructor(topics: string[] = []) {
    this.topics = topics;
  }

  /**
   * 分析一轮的动作并更新 agent belief。
   * 1:1 翻译自 Python analyze_round。
   *
   * @param dbPath 平台 SQLite 数据库路径。
   * @param beliefStates 可变的 agent_id → BeliefState 映射。
   * @param activeAgentIds 本轮活跃的 agent ID 列表。
   * @param roundNum 当前轮次编号。
   * @param actualActions 可选的本轮动作字典列表（当 rec 表为空时作为构建 posts_seen 的回退）。
   * @returns 本轮所有指标的 RoundSnapshot。
   */
  analyzeRound(
    dbPath: string,
    beliefStates: Map<number, BeliefState>,
    activeAgentIds: number[],
    roundNum: number,
    actualActions?: Array<Record<string, unknown>>,
  ): RoundSnapshot {
    const snapshot = new RoundSnapshot(roundNum);
    snapshot.timestamp = new Date().toISOString();
    snapshot.activeAgentCount = activeAgentIds.length;

    let followGraph: Map<number, Set<number>> = new Map(); // follower_id -> set of followee_ids
    let postsSeenByAgent: Map<number, Array<Record<string, unknown>>> = new Map();
    let engagementByAgent: Map<number, Record<string, number>> = new Map();

    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath);
      db.pragma('journal_mode = WAL'); // 更好的并发读写
      db.pragma('synchronous = NORMAL'); // 更快的写入（WAL 下安全）

      // 获取本轮创建的帖子（近似：最后 N 行）
      const postsThisRound = this._getRecentPosts(db, activeAgentIds.length * 2);
      snapshot.totalPostsCreated = postsThisRound.length;

      // 获取互动数据
      engagementByAgent = this._getEngagementByAgent(db, activeAgentIds);
      let totalEngagements = 0;
      for (const e of engagementByAgent.values()) {
        totalEngagements += (e.likes_received ?? 0) + (e.dislikes_received ?? 0);
      }
      snapshot.totalEngagements = totalEngagements;

      // 获取每个 agent 看到的帖子（来自 rec 表）
      postsSeenByAgent = this._getPostsSeenByAgent(db, activeAgentIds);

      // 加载社交图用于回退帖子分发
      followGraph = this._getFollowGraph(db, activeAgentIds);

      // 获取热门病毒式帖子
      snapshot.viralPosts = this._getViralPosts(db, 3);

      db.close();
      db = null;
    } catch {
      // 异常时保持空数据
      if (db) {
        try { db.close(); } catch { /* 忽略关闭错误 */ }
        db = null;
      }
    }

    // 回退：如果 rec 表为大多数 agent 提供的帖子很少，
    // 则从本轮的 actual_actions 构建 posts_seen。
    let agentsWithPosts = 0;
    for (const aid of activeAgentIds) {
      if (postsSeenByAgent.get(aid) && postsSeenByAgent.get(aid)!.length > 0) {
        agentsWithPosts += 1;
      }
    }
    const recCoverage = agentsWithPosts / Math.max(activeAgentIds.length, 1);
    if (recCoverage < 0.5 && actualActions) {
      const actionPosts = this._buildPostsSeenFromActions(
        actualActions, activeAgentIds, followGraph,
      );
      // 合并：对于从 rec 没拿到数据的 agent，使用 action 派生的数据
      for (const aid of activeAgentIds) {
        const existing = postsSeenByAgent.get(aid);
        if ((!existing || existing.length === 0) && actionPosts.get(aid)) {
          postsSeenByAgent.set(aid, actionPosts.get(aid)!);
        }
      }
    }

    // 为每个活跃 agent 更新 belief
    for (const agentId of activeAgentIds) {
      if (!beliefStates.has(agentId)) {
        continue;
      }

      const bs = beliefStates.get(agentId)!;
      const postsSeen = postsSeenByAgent.get(agentId) ?? [];
      const ownEngagement = engagementByAgent.get(agentId) ?? {};

      // 关键：真正调用 BeliefState.updateFromRound 激活 belief 更新
      const deltas = bs.updateFromRound(postsSeen, ownEngagement, roundNum);

      snapshot.beliefPositions.set(agentId, Object.fromEntries(bs.positions));
      if (deltas && Object.keys(deltas).length > 0) {
        snapshot.beliefDeltas.set(agentId, deltas);
      }
    }

    // 计算聚合情绪
    for (const topic of this.topics) {
      const allPositions: number[] = [];
      for (const bs of beliefStates.values()) {
        if (bs.positions.has(topic)) {
          allPositions.push(bs.positions.get(topic) ?? 0.0);
        }
      }
      if (allPositions.length > 0) {
        const sum = allPositions.reduce((a, b) => a + b, 0);
        snapshot.sentimentSummary[topic] = Math.round((sum / allPositions.length) * 1000) / 1000;
      }
    }

    return snapshot;
  }

  /**
   * 为下一轮提示生成 per-agent 反馈文本。
   * 1:1 翻译自 Python generate_agent_feedback。
   *
   * @returns 反馈文本，无有意义内容时返回空字符串。
   */
  generateAgentFeedback(
    snapshot: RoundSnapshot,
    agentId: number,
    _beliefState?: BeliefState,
  ): string {
    const lines: string[] = [];

    // 自己帖子的互动
    // （从快照近似——精确的 per-agent 互动需要上面已查询的 trace 表）
    const deltas = snapshot.beliefDeltas.get(agentId) ?? {};
    if (deltas && Object.keys(deltas).length > 0) {
      for (const [topic, delta] of Object.entries(deltas)) {
        if (Math.abs(delta) > 0.05) {
          const direction = delta > 0 ? 'more supportive' : 'more skeptical';
          lines.push(
            `After reading others' perspectives on ${topic}, ` +
            `you've become slightly ${direction}.`,
          );
        }
      }
    }

    // 世界状态摘要
    if (snapshot.viralPosts.length > 0) {
      const top = snapshot.viralPosts[0];
      const content = String(top.content ?? '');
      const numLikes = Number(top.num_likes ?? 0);
      lines.push(
        `The most discussed post this round: ` +
        `"${content.substring(0, 100)}" (${numLikes} likes)`,
      );
    }

    // 情绪变化
    for (const [topic, avg] of Object.entries(snapshot.sentimentSummary)) {
      const label = avg > 0.1 ? 'supportive' : avg < -0.1 ? 'opposed' : 'divided';
      lines.push(
        `Community sentiment on ${topic}: generally ${label} (avg: ${avg.toFixed(2)})`,
      );
    }

    if (lines.length === 0) {
      return '';
    }

    return '[Round Update]\n' + lines.join('\n');
  }

  // ── SQLite 查询（批量化以提升性能）──────────────────────────────

  /** 获取最近的帖子。1:1 翻译自 Python _get_recent_posts。 */
  _getRecentPosts(db: Database.Database, limit: number): Array<Record<string, unknown>> {
    try {
      return db
        .prepare(
          'SELECT post_id, user_id, content, num_likes, num_dislikes ' +
          'FROM post ORDER BY created_at DESC LIMIT ?',
        )
        .all(limit) as Array<Record<string, unknown>>;
    } catch {
      return [];
    }
  }

  /** 获取每个 agent 帖子收到的赞/踩——单次批量查询。1:1 翻译自 Python _get_engagement_by_agent。 */
  _getEngagementByAgent(
    db: Database.Database,
    agentIds: number[],
  ): Map<number, Record<string, number>> {
    const result = new Map<number, Record<string, number>>();
    if (agentIds.length === 0) {
      return result;
    }
    try {
      const placeholders = agentIds.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT user_id, COALESCE(SUM(num_likes), 0) as likes, ` +
          `COALESCE(SUM(num_dislikes), 0) as dislikes ` +
          `FROM post WHERE user_id IN (${placeholders}) ` +
          `GROUP BY user_id`,
        )
        .all(...agentIds) as Array<{ user_id: number; likes: number; dislikes: number }>;
      for (const row of rows) {
        result.set(row.user_id, {
          likes_received: row.likes,
          dislikes_received: row.dislikes,
        });
      }
    } catch {
      // 忽略错误
    }
    return result;
  }

  /** 获取推荐给所有活跃 agent 的帖子——单次批量查询。1:1 翻译自 Python _get_posts_seen_by_agent。 */
  _getPostsSeenByAgent(
    db: Database.Database,
    agentIds: number[],
  ): Map<number, Array<Record<string, unknown>>> {
    const result = new Map<number, Array<Record<string, unknown>>>();
    for (const aid of agentIds) {
      result.set(aid, []);
    }
    if (agentIds.length === 0) {
      return result;
    }
    try {
      const placeholders = agentIds.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT r.user_id, p.content, p.user_id as author_id, ` +
          `p.num_likes, p.num_dislikes ` +
          `FROM rec r JOIN post p ON r.post_id = p.post_id ` +
          `WHERE r.user_id IN (${placeholders})`,
        )
        .all(...agentIds) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const uid = Number(row.user_id);
        if (result.has(uid)) {
          result.get(uid)!.push(row);
        }
      }
    } catch {
      // 忽略错误
    }
    return result;
  }

  /** 加载活跃 agent 的关注图（follower -> set of followees）。1:1 翻译自 Python _get_follow_graph。 */
  _getFollowGraph(
    db: Database.Database,
    agentIds: number[],
  ): Map<number, Set<number>> {
    const graph = new Map<number, Set<number>>();
    for (const aid of agentIds) {
      graph.set(aid, new Set());
    }
    if (agentIds.length === 0) {
      return graph;
    }
    try {
      const placeholders = agentIds.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT follower_id, followee_id FROM follow ` +
          `WHERE follower_id IN (${placeholders})`,
        )
        .all(...agentIds) as Array<{ follower_id: number; followee_id: number }>;
      for (const row of rows) {
        const fid = row.follower_id;
        if (graph.has(fid)) {
          graph.get(fid)!.add(row.followee_id);
        }
      }
    } catch {
      // 忽略错误
    }
    return graph;
  }

  /**
   * 从本轮的实际动作构建每个 agent 看到的帖子。
   * 1:1 翻译自 Python _build_posts_seen_from_actions。
   *
   * 当以下条件满足时 agent "看到" 帖子：
   * 1. 帖子由其关注的人创建，或
   * 2. 帖子本轮收到互动（赞/评论）（热门），或
   * 3. agent 直接与之互动（赞、评论等）
   *
   * 当 rec 表为空时作为回退。
   */
  _buildPostsSeenFromActions(
    actualActions: Array<Record<string, unknown>>,
    activeAgentIds: number[],
    followGraph: Map<number, Set<number>>,
  ): Map<number, Array<Record<string, unknown>>> {
    const result = new Map<number, Array<Record<string, unknown>>>();
    for (const aid of activeAgentIds) {
      result.set(aid, []);
    }

    // 收集本轮创建的所有帖子（来自 CREATE_POST 动作）
    const roundPosts = new Map<number, Record<string, unknown>>(); // keyed by agent_id (author)
    // 跟踪本轮哪些帖子收到互动
    const engagedPosts = new Map<number, number>(); // post_author_id -> engagement count
    // 跟踪哪个 agent 与哪个作者的内容互动
    const agentInteractions = new Map<number, Set<number>>();
    for (const aid of activeAgentIds) {
      agentInteractions.set(aid, new Set());
    }

    for (const action of actualActions) {
      const agentId = action.agent_id as number | undefined;
      const actionType = String(action.action_type ?? '');
      const args = (action.action_args ?? {}) as Record<string, unknown>;

      if (actionType === 'CREATE_POST') {
        const content = String(args.content ?? '');
        if (content && agentId !== undefined) {
          roundPosts.set(agentId, {
            content,
            author_id: agentId,
            num_likes: 0,
            num_dislikes: 0,
          });
        }
      } else if (actionType === 'CREATE_COMMENT') {
        const content = String(args.content ?? '');
        let postAuthor = args.post_author_id as number | undefined;
        if (content && agentId !== undefined) {
          // 评论本身充当一个别人能看到的小帖子
          if (!roundPosts.has(agentId)) {
            roundPosts.set(agentId, {
              content,
              author_id: agentId,
              num_likes: 0,
              num_dislikes: 0,
            });
          }
          // 跟踪对父帖子作者的互动
          if (postAuthor !== undefined) {
            postAuthor = Number(postAuthor);
            if (!isNaN(postAuthor)) {
              engagedPosts.set(postAuthor, (engagedPosts.get(postAuthor) ?? 0) + 1);
              if (agentInteractions.has(agentId)) {
                agentInteractions.get(agentId)!.add(postAuthor);
              }
            }
          }
        }
      } else if (actionType === 'LIKE_POST' || actionType === 'DISLIKE_POST') {
        let postAuthor = args.post_author_id as number | undefined;
        const postContent = String(args.post_content ?? '');
        if (postAuthor !== undefined) {
          postAuthor = Number(postAuthor);
          if (!isNaN(postAuthor)) {
            engagedPosts.set(postAuthor, (engagedPosts.get(postAuthor) ?? 0) + 1);
            if (agentId !== undefined && agentInteractions.has(agentId)) {
              agentInteractions.get(agentId)!.add(postAuthor);
            }
            // 如果从 enrichment 中拿到了帖子内容，记录它
            if (postContent && !roundPosts.has(postAuthor)) {
              roundPosts.set(postAuthor, {
                content: postContent,
                author_id: postAuthor,
                num_likes: actionType === 'LIKE_POST' ? 1 : 0,
                num_dislikes: actionType === 'DISLIKE_POST' ? 1 : 0,
              });
            }
          }
        }
      } else if (actionType === 'REPOST' || actionType === 'QUOTE_POST') {
        const content = String(args.content ?? '');
        if (content && agentId !== undefined && !roundPosts.has(agentId)) {
          roundPosts.set(agentId, {
            content,
            author_id: agentId,
            num_likes: 0,
            num_dislikes: 0,
          });
        }
      }
    }

    // 识别"热门"作者（内容收到互动的）
    const popularThreshold = 1; // 至少 1 次互动动作
    const popularAuthors = new Set<number>();
    for (const [authorId, count] of engagedPosts) {
      if (count >= popularThreshold && roundPosts.has(authorId)) {
        popularAuthors.add(authorId);
      }
    }

    // 将帖子分发给 agent
    for (const agentId of activeAgentIds) {
      const seen: Array<Record<string, unknown>> = [];
      const following = followGraph.get(agentId) ?? new Set<number>();

      for (const [authorId, postData] of roundPosts) {
        if (authorId === agentId) {
          continue; // 跳过自己的帖子
        }

        const shouldSee =
          following.has(authorId) || // 关注了作者
          popularAuthors.has(authorId) || // 帖子是热门的
          (agentInteractions.get(agentId)?.has(authorId) ?? false); // 互动过

        if (shouldSee) {
          seen.push(postData);
        }
      }

      // 如果 agent 还是没看到任何帖子，给他们展示一轮帖子的样本
      // （模拟浏览 / 发现 feed）
      if (seen.length === 0 && roundPosts.size > 0) {
        const otherPosts: Array<Record<string, unknown>> = [];
        for (const [aid, p] of roundPosts) {
          if (aid !== agentId) {
            otherPosts.push(p);
          }
        }
        // 展示最多 3 个随机帖子作为"发现"
        const sampleSize = Math.min(3, otherPosts.length);
        if (sampleSize > 0) {
          // Fisher-Yates 随机采样（对应 Python random.sample）
          const shuffled = [...otherPosts];
          for (let i = shuffled.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
          }
          seen.push(...shuffled.slice(0, sampleSize));
        }
      }

      result.set(agentId, seen);
    }

    return result;
  }

  /** 获取热门病毒式帖子。1:1 翻译自 Python _get_viral_posts。 */
  _getViralPosts(db: Database.Database, limit: number = 3): Array<Record<string, unknown>> {
    try {
      return db
        .prepare(
          'SELECT post_id, user_id, content, num_likes, num_dislikes ' +
          'FROM post ORDER BY num_likes DESC LIMIT ?',
        )
        .all(limit) as Array<Record<string, unknown>>;
    } catch {
      return [];
    }
  }
}

// ---------------------------------------------------------------------------
// updateTrustFromActions — 根据动作更新 agent 信任度
// ---------------------------------------------------------------------------

/**
 * 根据本轮动作更新 agent 信任度。
 * 1:1 翻译自 Python update_trust_from_actions。
 *
 * @param beliefStates agent_id → BeliefState 映射。
 * @param actions 动作字典列表，包含 agent_id, action_type, action_args 键。
 */
export function updateTrustFromActions(
  beliefStates: Map<number, BeliefState>,
  actions: Array<Record<string, unknown>>,
): void {
  const trustActions: Record<string, string> = {
    LIKE_POST: 'like',
    DISLIKE_POST: 'dislike',
    FOLLOW: 'follow',
    UNFOLLOW: 'unfollow',
    MUTE: 'mute',
    LIKE_COMMENT: 'like',
    DISLIKE_COMMENT: 'dislike',
  };

  for (const action of actions) {
    const agentId = action.agent_id as number | undefined;
    const actionType = String(action.action_type ?? '');
    const args = (action.action_args ?? {}) as Record<string, unknown>;

    const trustAction = trustActions[actionType];
    if (!trustAction || agentId === undefined || !beliefStates.has(agentId)) {
      continue;
    }

    // 确定目标 agent
    let targetId =
      (args.post_author_id as number | undefined) ??
      (args.followee_id as number | undefined) ??
      (args.target_user_id as number | undefined) ??
      (args.comment_author_id as number | undefined);

    if (targetId !== undefined && targetId !== null) {
      targetId = Number(targetId);
      if (!isNaN(targetId)) {
        beliefStates.get(agentId)!.updateTrust(targetId, trustAction);
      }
    }
  }
}
