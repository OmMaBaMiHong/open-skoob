/**
 * Belief system integration helpers for simulation scripts.
 * Translated from backend/scripts/belief_integration.py
 */
import * as fs from 'fs';
import * as path from 'path';
import { BeliefState } from '../agent/belief-state.js';
import { setObservationContext } from '../observation-context.js';

export interface RoundSnapshot {
  roundNum: number;
  timestamp: string;
  totalPostsCreated: number;
  totalEngagements: number;
  activeAgentCount: number;
  beliefPositions: Record<number, Record<string, number>>;
  beliefDeltas: Record<number, Record<string, number>>;
  viralPosts: Array<Record<string, unknown>>;
  sentimentSummary: Record<string, number>;
}

export class SimulationTrajectory {
  snapshots: RoundSnapshot[] = [];
  topics: string[] = [];

  addSnapshot(snapshot: RoundSnapshot): void {
    this.snapshots.push(snapshot);
  }

  save(filePath: string): void {
    const data = {
      topics: this.topics,
      total_rounds: this.snapshots.length,
      snapshots: this.snapshots.map((s) => ({
        round_num: s.roundNum,
        timestamp: s.timestamp,
        total_posts_created: s.totalPostsCreated,
        total_engagements: s.totalEngagements,
        active_agent_count: s.activeAgentCount,
        belief_positions: Object.fromEntries(
          Object.entries(s.beliefPositions).map(([k, v]) => [String(k), v])
        ),
        belief_deltas: Object.fromEntries(
          Object.entries(s.beliefDeltas).map(([k, v]) => [String(k), v])
        ),
        viral_posts: s.viralPosts,
        sentiment_summary: s.sentimentSummary,
      })),
      belief_trajectories: this.computeTrajectories(),
      opinion_convergence: this.computeConvergence(),
      turning_points: this.findTurningPoints(),
    };
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
  }

  computeTrajectories(): Record<string, Array<Record<string, number>>> {
    const trajectories: Record<string, Array<Record<string, number>>> = {};
    for (const topic of this.topics) {
      const trajectory: Array<Record<string, number>> = [];
      for (const snap of this.snapshots) {
        const positions = Object.values(snap.beliefPositions)
          .map((pos) => pos[topic])
          .filter((v): v is number => v !== undefined);
        if (positions.length > 0) {
          trajectory.push({
            round: snap.roundNum,
            mean: positions.reduce((a, b) => a + b, 0) / positions.length,
            min: Math.min(...positions),
            max: Math.max(...positions),
            spread: Math.max(...positions) - Math.min(...positions),
          });
        }
      }
      trajectories[topic] = trajectory;
    }
    return trajectories;
  }

  public computeConvergence(): Record<string, number> {
    const convergence: Record<string, number> = {};
    for (const topic of this.topics) {
      if (this.snapshots.length < 2) {
        convergence[topic] = 0;
        continue;
      }
      const first = this.snapshots[0];
      const last = this.snapshots[this.snapshots.length - 1];
      const firstPositions = Object.values(first.beliefPositions)
        .map((pos) => pos[topic])
        .filter((v): v is number => v !== undefined);
      const lastPositions = Object.values(last.beliefPositions)
        .map((pos) => pos[topic])
        .filter((v): v is number => v !== undefined);

      if (firstPositions.length === 0 || lastPositions.length === 0) {
        convergence[topic] = 0;
        continue;
      }

      const firstSpread = Math.max(...firstPositions) - Math.min(...firstPositions);
      const lastSpread = Math.max(...lastPositions) - Math.min(...lastPositions);
      if (firstSpread === 0) {
        convergence[topic] = 0;
      } else {
        convergence[topic] = (firstSpread - lastSpread) / firstSpread;
      }
    }
    return convergence;
  }

  public findTurningPoints(): Array<Record<string, unknown>> {
    const turningPoints: Array<Record<string, unknown>> = [];
    for (let i = 2; i < this.snapshots.length; i++) {
      const prev = this.snapshots[i - 1];
      const curr = this.snapshots[i];
      for (const topic of this.topics) {
        const prevPositions = Object.values(prev.beliefPositions)
          .map((pos) => pos[topic])
          .filter((v): v is number => v !== undefined);
        const currPositions = Object.values(curr.beliefPositions)
          .map((pos) => pos[topic])
          .filter((v): v is number => v !== undefined);

        if (prevPositions.length === 0 || currPositions.length === 0) continue;

        const prevMean = prevPositions.reduce((a, b) => a + b, 0) / prevPositions.length;
        const currMean = currPositions.reduce((a, b) => a + b, 0) / currPositions.length;

        if (Math.abs(currMean - prevMean) > 0.15) {
          const prevSpread = Math.max(...prevPositions) - Math.min(...prevPositions);
          const currSpread = Math.max(...currPositions) - Math.min(...currPositions);

          turningPoints.push({
            round: curr.roundNum,
            topic,
            previous_mean: Math.round(prevMean * 1000) / 1000,
            current_mean: Math.round(currMean * 1000) / 1000,
            spread_change: Math.round((currSpread - prevSpread) * 1000) / 1000,
          });
        }
      }
    }
    return turningPoints;
  }
}

export class BeliefTracker {
  topics: string[];
  platform: string;
  simulationDir: string;
  beliefStates: Record<number, BeliefState> = {};
  trajectory: SimulationTrajectory;

  constructor(config: Record<string, unknown>, simulationDir: string, platform: string) {
    this.platform = platform;
    this.simulationDir = simulationDir;

    const simulationReq = String(config.simulation_requirement || '');
    this.topics = this.extractTopicsFromRequirement(simulationReq);

    this.trajectory = new SimulationTrajectory();
    this.trajectory.topics = this.topics;

    const agentConfigs = (config.agent_configs || []) as Array<Record<string, unknown>>;
    for (const cfg of agentConfigs) {
      const agentId = Number(cfg.agent_id || 0);
      this.beliefStates[agentId] = BeliefState.fromProfile(cfg, this.topics);
    }

    this.loadBeliefStatesIfExists();
  }

  private extractTopicsFromRequirement(requirement: string): string[] {
    const topics: string[] = [];
    const topicMatch = requirement.match(/topics?[:\s]+([^\n]+)/i);
    if (topicMatch) {
      const topicStr = topicMatch[1];
      topics.push(...topicStr.split(/[,;，；]/).map((t) => t.trim()).filter(Boolean));
    }
    if (topics.length === 0) {
      topics.push('general');
    }
    return topics;
  }

  private beliefStatesPath(): string {
    return path.join(this.simulationDir, `belief_states_${this.platform}.json`);
  }

  saveBeliefStates(): void {
    const filePath = this.beliefStatesPath();
    try {
      const payload = {
        platform: this.platform,
        topics: this.topics,
        agents: Object.fromEntries(
          Object.entries(this.beliefStates).map(([aid, bs]) => [String(aid), bs.toDict()])
        ),
      };
      const tmp = filePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
      fs.renameSync(tmp, filePath);
    } catch {
      // best-effort
    }
  }

  private loadBeliefStatesIfExists(): void {
    const filePath = this.beliefStatesPath();
    if (!fs.existsSync(filePath)) return;
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      const agents = data.agents || {};
      for (const [aidStr, bsDict] of Object.entries(agents)) {
        const aid = Number(aidStr);
        if (this.beliefStates[aid]) {
          this.beliefStates[aid] = BeliefState.fromDict(bsDict as Record<string, unknown>);
        }
      }
    } catch {
      // best-effort
    }
  }

  getSummary(): string {
    const convergence = this.trajectory.computeConvergence();
    const turning = this.trajectory.findTurningPoints();
    const lines = [`Belief tracking: ${this.topics.length} topics, ${Object.keys(this.beliefStates).length} agents`];
    for (const [topic, conv] of Object.entries(convergence)) {
      if (conv > 0.1) {
        lines.push(`  ${topic}: opinions CONVERGED by ${conv.toFixed(2)}`);
      } else if (conv < -0.1) {
        lines.push(`  ${topic}: opinions POLARIZED by ${Math.abs(conv).toFixed(2)}`);
      } else {
        lines.push(`  ${topic}: opinions stayed roughly stable`);
      }
    }
    if (turning.length > 0) {
      lines.push(`  ${turning.length} significant belief shifts detected`);
    }
    return lines.join('\n');
  }

  /**
   * Call after env.step() each round to update beliefs and inject context.
   * Equivalent to BeliefTracker.after_round() in belief_integration.py
   */
  afterRound(
    dbPath: string,
    env: any,
    activeAgents: Array<[number, any]>,
    roundNum: number,
    actualActions?: Array<Record<string, unknown>>,
  ): void {
    const activeIds = activeAgents.map(([aid]) => aid);

    // Update trust from explicit actions (like/dislike/follow)
    if (actualActions && actualActions.length > 0) {
      this.updateTrustFromActions(actualActions);
    }

    // Update beliefs from posts seen by each agent.
    // R2 修复：当 WonderwallEnv 的 RoundAnalyzer 集成路径同时启用时，env.step()
    // 已经调用过 BeliefState.updateFromRound（参见 wonderwall-env.ts:121-127 +
    // round-analyzer.ts:326）。此处跳过避免对同一 BeliefState 实例双更新；
    // BeliefTracker 独立运行（env 为空或未注入 roundAnalyzer）时仍执行。
    const envAnalyzerActive = !!(env && env.roundAnalyzer);
    if (!envAnalyzerActive) {
      for (const [agentId, agent] of activeAgents) {
        const bs = this.beliefStates[agentId];
        if (!bs) continue;

        const postsSeen = (actualActions || []).filter(
          (a) => a.agent_id !== agentId && a.action_type === 'CREATE_POST',
        );
        const ownEngagement = (actualActions || []).find(
          (a) => a.agent_id === agentId,
        ) || {};

        if (postsSeen.length > 0 || Object.keys(ownEngagement).length > 0) {
          bs.updateFromRound(postsSeen, ownEngagement, roundNum);
        }
      }
    }

    // Analyze round and update beliefs
    const snapshot = this.analyzeRound(
      dbPath,
      activeIds,
      roundNum,
      actualActions,
    );
    this.trajectory.addSnapshot(snapshot);

    // Inject updated beliefs into each active agent's system message
    for (const [agentId, agent] of activeAgents) {
      const bs = this.beliefStates[agentId];
      if (!bs) continue;

      const beliefText = bs.toPromptText();
      const feedback = this.generateAgentFeedback(snapshot, agentId, bs);
      let combined = beliefText;
      if (feedback) {
        combined += '\n\n' + feedback;
      }
      if (combined.trim()) {
        this.injectBeliefContext(agent, combined);
      }
    }

    // Persist trajectory after every round
    try {
      this.saveTrajectory();
    } catch {
      // Per-round saves are best-effort
    }

    // Save belief states for pause/resume
    this.saveBeliefStates();
  }

  /**
   * Update trust between agents based on explicit actions.
   * Uses action strings ("like", "dislike", "follow", "unfollow") matching
   * Python's update_trust_from_actions() in belief_integration.py.
   */
  private updateTrustFromActions(actions: Array<Record<string, unknown>>): void {
    for (const action of actions) {
      const agentId = action.agent_id as number;
      const actionType = String(action.action_type || '');
      const args = (action.action_args || {}) as Record<string, unknown>;

      const bs = this.beliefStates[agentId];
      if (!bs) continue;

      const targetId = args.target_user_id as number;
      if (targetId === undefined) continue;

      switch (actionType) {
        case 'LIKE_POST':
        case 'LIKE_COMMENT':
        case 'FOLLOW':
          bs.updateTrust(targetId, 'like');
          break;
        case 'DISLIKE_POST':
        case 'DISLIKE_COMMENT':
        case 'MUTE':
          bs.updateTrust(targetId, 'dislike');
          break;
        case 'UNFOLLOW':
          bs.updateTrust(targetId, 'unfollow');
          break;
      }
    }
  }

  /**
   * Analyze a round and produce a snapshot.
   * Equivalent to RoundAnalyzer.analyze_round() in round_analyzer.py
   */
  private analyzeRound(
    _dbPath: string,
    activeAgentIds: number[],
    roundNum: number,
    actualActions?: Array<Record<string, unknown>>,
  ): RoundSnapshot {
    const totalPostsCreated = (actualActions || []).filter(
      (a) => a.action_type === 'CREATE_POST' || a.action_type === 'CREATE_COMMENT',
    ).length;

    const totalEngagements = (actualActions || []).filter(
      (a) =>
        a.action_type === 'LIKE_POST' ||
        a.action_type === 'DISLIKE_POST' ||
        a.action_type === 'LIKE_COMMENT' ||
        a.action_type === 'DISLIKE_COMMENT' ||
        a.action_type === 'REPOST',
    ).length;

    const activeAgentCount = activeAgentIds.length;

    const beliefPositions: Record<number, Record<string, number>> = {};
    const beliefDeltas: Record<number, Record<string, number>> = {};

    for (const aid of activeAgentIds) {
      const bs = this.beliefStates[aid];
      if (!bs) continue;
      beliefPositions[aid] = {};
      beliefDeltas[aid] = {};
      for (const topic of this.topics) {
        const position = bs.positions.get(topic) ?? 0;
        beliefPositions[aid][topic] = position;
        beliefDeltas[aid][topic] = 0;
      }
    }

    if (this.trajectory.snapshots.length > 0) {
      const prevSnapshot = this.trajectory.snapshots[this.trajectory.snapshots.length - 1];
      for (const aid of activeAgentIds) {
        const prevPos = prevSnapshot.beliefPositions[aid];
        const currPos = beliefPositions[aid];
        if (prevPos && currPos) {
          for (const topic of this.topics) {
            const prev = prevPos[topic] ?? 0;
            const curr = currPos[topic] ?? 0;
            beliefDeltas[aid][topic] = curr - prev;
          }
        }
      }
    }

    const viralPosts = (actualActions || [])
      .filter((a) => {
        const args = (a.action_args || {}) as Record<string, unknown>;
        return (
          (a.action_type === 'CREATE_POST' || a.action_type === 'CREATE_COMMENT') &&
          args.content &&
          String(args.content).length > 20
        );
      })
      .slice(0, 3)
      .map((a) => ({
        agent_id: a.agent_id,
        agent_name: a.agent_name || `Agent_${a.agent_id}`,
        content: ((a.action_args || {}) as Record<string, unknown>).content,
        action_type: a.action_type,
      }));

    const sentimentSummary: Record<string, number> = {};
    for (const topic of this.topics) {
      const positions = activeAgentIds
        .map((aid) => beliefPositions[aid]?.[topic])
        .filter((v): v is number => v !== undefined);
      if (positions.length > 0) {
        sentimentSummary[topic] = positions.reduce((a, b) => a + b, 0) / positions.length;
      }
    }

    return {
      roundNum,
      timestamp: new Date().toISOString(),
      totalPostsCreated,
      totalEngagements,
      activeAgentCount,
      beliefPositions,
      beliefDeltas,
      viralPosts,
      sentimentSummary,
    };
  }

  private generateAgentFeedback(
    snapshot: RoundSnapshot,
    agentId: number,
    bs: BeliefState,
  ): string {
    const lines: string[] = [];

    const deltas = snapshot.beliefDeltas[agentId];
    if (deltas) {
      for (const [topic, delta] of Object.entries(deltas)) {
        if (Math.abs(delta) > 0.05) {
          const direction = delta > 0 ? 'strengthened' : 'weakened';
          lines.push(`Your position on "${topic}" has ${direction} (change: ${delta.toFixed(2)})`);
        }
      }
    }

    let trustChanged = false;
    for (const [, trustLevel] of bs.trust.entries()) {
      if (trustLevel !== 0.5) {
        trustChanged = true;
        break;
      }
    }
    if (trustChanged) {
      const trustedAgents: string[] = [];
      const distrustedAgents: string[] = [];
      for (const [otherId, trustLevel] of bs.trust.entries()) {
        if (trustLevel > 0.5) trustedAgents.push(`Agent ${otherId}`);
        if (trustLevel < 0.5) distrustedAgents.push(`Agent ${otherId}`);
      }
      if (trustedAgents.length > 0) {
        lines.push(`You have developed strong trust in: ${trustedAgents.join(', ')}`);
      }
      if (distrustedAgents.length > 0) {
        lines.push(`You have developed distrust toward: ${distrustedAgents.join(', ')}`);
      }
    }

    return lines.length > 0 ? lines.join('\n') : '';
  }

  /**
   * 信念每轮都变，只能进 user 尾部的观察区：以前改写 system 末尾，
   * 让 system 每轮不同，Anthropic 的 system 缓存每轮失效（docs/plans/2026-10-01-memory-consumption-dev-checklist.md P0-5）。
   * 从旧 checkpoint 恢复的智能体 system 里可能还留着旧的信念段，顺手剥掉。
   */
  private injectBeliefContext(agent: any, context: string): void {
    const BELIEF_MARKER = '\n\n# BELIEF STATE';
    const content: string = typeof agent.systemMessage === 'string'
      ? agent.systemMessage
      : agent.systemMessage?.content || '';
    const markerPos = content.indexOf(BELIEF_MARKER);
    if (markerPos !== -1) {
      const nextMarker = content.indexOf('\n\n# ', markerPos + BELIEF_MARKER.length);
      const cleaned = nextMarker !== -1 ? content.slice(0, markerPos) + content.slice(nextMarker) : content.slice(0, markerPos);
      if (typeof agent.systemMessage === 'object' && agent.systemMessage !== null) agent.systemMessage.content = cleaned;
      else agent.systemMessage = cleaned;
    }
    if (agent.environment) setObservationContext(agent.environment, 'belief', `# BELIEF STATE\n${context}`);
  }


  saveTrajectory(): string {
    const perPlatformPath = path.join(
      this.simulationDir,
      `trajectory_${this.platform}.json`,
    );
    this.trajectory.save(perPlatformPath);
    mergePerPlatformTrajectories(this.simulationDir);
    return perPlatformPath;
  }
}

function mergePerPlatformTrajectories(simDir: string): void {
  if (!fs.existsSync(simDir)) return;
  const files = fs.readdirSync(simDir).filter(
    (f) => f.startsWith('trajectory_') && f.endsWith('.json'),
  );
  if (files.length === 0) return;

  const merged: Record<number, Record<string, unknown>> = {};
  const topics = new Set<string>();

  for (const file of files) {
    const filePath = path.join(simDir, file);
    let data: any;
    try {
      data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch {
      continue;
    }
    for (const t of data.topics || []) {
      topics.add(t);
    }
    for (const snap of data.snapshots || []) {
      const rn = snap.round_num;
      if (rn === undefined) continue;
      if (!merged[rn]) {
        merged[rn] = {
          round_num: rn,
          timestamp: snap.timestamp || '',
          total_posts_created: 0,
          total_engagements: 0,
          active_agent_count: 0,
          belief_positions: {},
          belief_deltas: {},
          viral_posts: [],
          sentiment_summary: {},
        };
      }
      const slot = merged[rn];
      (slot.total_posts_created as number) += snap.total_posts_created || 0;
      (slot.total_engagements as number) += snap.total_engagements || 0;
      (slot.active_agent_count as number) += snap.active_agent_count || 0;
      Object.assign(slot.belief_positions as Record<string, unknown>, snap.belief_positions || {});
      Object.assign(slot.belief_deltas as Record<string, unknown>, snap.belief_deltas || {});
      (slot.viral_posts as any[]).push(...(snap.viral_posts || []));
      Object.assign(slot.sentiment_summary as Record<string, unknown>, snap.sentiment_summary || {});
    }
  }

  const traj = new SimulationTrajectory();
  traj.topics = Array.from(topics).sort();
  for (const rn of Object.keys(merged).map(Number).sort((a, b) => a - b)) {
    const s = merged[rn];
    const coerce = (d: Record<string, unknown>): Record<number, unknown> => {
      const out: Record<number, unknown> = {};
      for (const [k, v] of Object.entries(d)) {
        const n = Number(k);
        if (!isNaN(n)) out[n] = v;
      }
      return out;
    };

    traj.addSnapshot({
      roundNum: s.round_num as number,
      timestamp: s.timestamp as string,
      totalPostsCreated: s.total_posts_created as number,
      totalEngagements: s.total_engagements as number,
      activeAgentCount: s.active_agent_count as number,
      beliefPositions: coerce(s.belief_positions as Record<string, unknown>) as any,
      beliefDeltas: coerce(s.belief_deltas as Record<string, unknown>) as any,
      viralPosts: s.viral_posts as any[],
      sentimentSummary: s.sentiment_summary as Record<string, number>,
    });
  }

  traj.save(path.join(simDir, 'trajectory.json'));
}
