/**
 * 事件系统测试：EventStore + EventMerger + GossipPerception + StrategyGene
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { EventStore, actionToEvent, type SimulationEvent } from './event-store.js';
import { EventMerger } from './event-merger.js';
import { GossipPerception } from './gossip-perception.js';
import { StrategyGenePool, StrategyGeneExtractor } from './strategy-gene.js';
import { AgentGraph } from '../agent/agent-graph.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ── EventStore 测试 ──

describe('EventStore', () => {
  let store: EventStore;

  beforeEach(() => {
    store = new EventStore();
  });

  it('添加和查询事件', () => {
    const event: SimulationEvent = {
      id: 'evt-001',
      round: 1,
      type: 'action',
      actor: 1,
      action: 'create_post',
      targets: [],
      payload: { content: '测试帖子' },
      visibility: 'public',
      intensity: 0.7,
      timestamp: Date.now(),
    };
    store.addEvent(event);

    expect(store.size).toBe(1);
    expect(store.getRound(1)).toHaveLength(1);
    expect(store.getAgentEvents(1)).toHaveLength(1);
  });

  it('按类型过滤', () => {
    for (let i = 0; i < 5; i++) {
      store.addEvent({
        id: `evt-${i}`,
        round: 1,
        type: i % 2 === 0 ? 'action' : 'emergence',
        actor: i,
        action: 'create_post',
        targets: [],
        payload: {},
        visibility: 'public',
        intensity: 0.5,
        timestamp: Date.now(),
      });
    }

    const actions = store.query({ type: 'action' });
    expect(actions).toHaveLength(3);

    const emergence = store.query({ type: 'emergence' });
    expect(emergence).toHaveLength(2);
  });

  it('按 agent 参与过滤', () => {
    store.addEvent({
      id: 'evt-001',
      round: 1,
      type: 'action',
      actor: 1,
      action: 'create_post',
      targets: [2, 3],
      payload: {},
      visibility: 'public',
      intensity: 0.5,
      timestamp: Date.now(),
    });

    expect(store.query({ involvedAgent: 1 })).toHaveLength(1);
    expect(store.query({ involvedAgent: 2 })).toHaveLength(1);
    expect(store.query({ involvedAgent: 3 })).toHaveLength(1);
    expect(store.query({ involvedAgent: 99 })).toHaveLength(0);
  });

  it('按强度过滤', () => {
    for (let i = 0; i < 10; i++) {
      store.addEvent({
        id: `evt-${i}`,
        round: 1,
        type: 'action',
        actor: i,
        action: 'create_post',
        targets: [],
        payload: {},
        visibility: 'public',
        intensity: i / 10,
        timestamp: Date.now(),
      });
    }

    const highIntensity = store.query({ minIntensity: 0.7 });
    expect(highIntensity).toHaveLength(3); // 0.7, 0.8, 0.9
  });

  it('持久化到磁盘', () => {
    const dir = mkdtempSync(join(tmpdir(), 'events-test-'));
    try {
      const persistStore = new EventStore(dir);
      persistStore.addEvent({
        id: 'evt-001',
        round: 1,
        type: 'action',
        actor: 1,
        action: 'create_post',
        targets: [],
        payload: { content: '持久化测试' },
        visibility: 'public',
        intensity: 0.7,
        timestamp: Date.now(),
      });

      // 验证文件存在
      const { existsSync, readFileSync } = require('node:fs');
      expect(existsSync(join(dir, 'events.jsonl'))).toBe(true);

      const content = readFileSync(join(dir, 'events.jsonl'), 'utf-8');
      const parsed = JSON.parse(content.trim());
      expect(parsed.id).toBe('evt-001');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── actionToEvent 测试 ──

describe('actionToEvent', () => {
  it('从仿真动作创建结构化事件', () => {
    const action = {
      agent_id: 42,
      agent_name: '萧炎',
      action_type: 'create_post',
      action_args: { content: '三十年河东', stance: 'support', topic: '魂殿' },
      round: 5,
      platform: 'twitter',
    };

    const event = actionToEvent(action, 5, 'twitter');

    expect(event.actor).toBe(42);
    expect(event.action).toBe('create_post');
    expect(event.round).toBe(5);
    expect(event.payload.content).toBe('三十年河东');
    expect(event.intensity).toBeGreaterThan(0);
  });

  it('计算不同动作类型的强度', () => {
    const postAction = actionToEvent({ action_type: 'create_post', action_args: { content: 'a' } }, 1);
    const likeAction = actionToEvent({ action_type: 'like_post', action_args: {} }, 1);
    const nothingAction = actionToEvent({ action_type: 'do_nothing', action_args: {} }, 1);

    expect(postAction.intensity).toBeGreaterThan(likeAction.intensity);
    expect(likeAction.intensity).toBeGreaterThan(nothingAction.intensity);
  });
});

// ── EventMerger 测试 ──

describe('EventMerger', () => {
  let merger: EventMerger;

  beforeEach(() => {
    merger = new EventMerger();
  });

  it('合并同类型事件', () => {
    const events: SimulationEvent[] = [];
    for (let i = 0; i < 5; i++) {
      events.push({
        id: `evt-${i}`,
        round: 1,
        type: 'action',
        actor: i,
        action: 'like_post',
        targets: [],
        payload: {},
        visibility: 'public',
        intensity: 0.3,
        timestamp: Date.now() + i * 1000,
      });
    }

    const summary = merger.mergeRound(events, 1);
    expect(summary.totalEvents).toBe(5);
    expect(summary.summaries.length).toBeGreaterThan(0);
  });

  it('检测冲突事件', () => {
    const events: SimulationEvent[] = [
      {
        id: 'evt-001',
        round: 1,
        type: 'action',
        actor: 1,
        action: 'create_post',
        targets: [],
        payload: { stance: 'support', topic: 'magic_system' },
        visibility: 'public',
        intensity: 0.7,
        timestamp: Date.now(),
      },
      {
        id: 'evt-002',
        round: 1,
        type: 'action',
        actor: 2,
        action: 'create_post',
        targets: [],
        payload: { stance: 'oppose', topic: 'magic_system' },
        visibility: 'public',
        intensity: 0.7,
        timestamp: Date.now(),
      },
    ];

    const summary = merger.mergeRound(events, 1);
    expect(summary.conflictCount).toBe(1);
  });

  it('中英文立场检测', () => {
    expect(EventMerger.detectStance('我支持这个观点')).toBe('support');
    expect(EventMerger.detectStance('我反对这个决定')).toBe('oppose');
    expect(EventMerger.detectStance('I support this')).toBe('support');
    expect(EventMerger.detectStance('I oppose this')).toBe('oppose');
    expect(EventMerger.detectStance('今天天气不错')).toBe('neutral');
  });
});

// ── GossipPerception 测试 ──

describe('GossipPerception', () => {
  let graph: AgentGraph;
  let gossip: GossipPerception;

  beforeEach(() => {
    graph = new AgentGraph();
    // 构建关系图：0-1-2-3（链状）
    for (let i = 0; i < 4; i++) {
      graph.addAgent(i, { name: `agent_${i}` });
    }
    graph.addEdge(0, 1);
    graph.addEdge(1, 0);
    graph.addEdge(1, 2);
    graph.addEdge(2, 1);
    graph.addEdge(2, 3);
    graph.addEdge(3, 2);

    gossip = new GossipPerception();
  });

  it('自己参与的事件：完整感知', () => {
    const event: SimulationEvent = {
      id: 'evt-001',
      round: 1,
      type: 'action',
      actor: 0,
      action: 'create_post',
      targets: [],
      payload: { content: '测试' },
      visibility: 'public',
      intensity: 0.8,
      timestamp: Date.now(),
    };

    const perception = gossip.computePerception(0, 1, [event], graph);
    expect(perception.events).toHaveLength(1);
    expect(perception.events[0]!.distance).toBe(0);
    expect(perception.events[0]!.fidelity).toBe(1);
  });

  it('邻居事件：第一跳感知', () => {
    const event: SimulationEvent = {
      id: 'evt-001',
      round: 1,
      type: 'action',
      actor: 0,
      action: 'create_post',
      targets: [],
      payload: { content: '测试' },
      visibility: 'public',
      intensity: 0.8,
      timestamp: Date.now(),
    };

    // Agent 1 是 Agent 0 的邻居
    const perception = gossip.computePerception(1, 1, [event], graph);
    expect(perception.events).toHaveLength(1);
    expect(perception.events[0]!.distance).toBe(1);
    expect(perception.events[0]!.fidelity).toBeGreaterThan(0.5);
  });

  it('远距离事件：衰减感知', () => {
    const event: SimulationEvent = {
      id: 'evt-001',
      round: 1,
      type: 'action',
      actor: 0,
      action: 'create_post',
      targets: [],
      payload: { content: '测试' },
      visibility: 'public',
      intensity: 0.9, // 高强度才能传播到远距离
      timestamp: Date.now(),
    };

    // Agent 3 距离 Agent 0 有 3 跳
    const perception = gossip.computePerception(3, 1, [event], graph);
    expect(perception.events).toHaveLength(1);
    expect(perception.events[0]!.distance).toBe(3);
    expect(perception.events[0]!.fidelity).toBeLessThan(0.5);
    expect(perception.events[0]!.isRumor).toBe(true);
  });

  it('低强度事件不传播', () => {
    const event: SimulationEvent = {
      id: 'evt-001',
      round: 1,
      type: 'action',
      actor: 0,
      action: 'do_nothing',
      targets: [],
      payload: {},
      visibility: 'public',
      intensity: 0.1, // 低于阈值
      timestamp: Date.now(),
    };

    // Agent 2 距离 2 跳，但事件强度太低
    const perception = gossip.computePerception(2, 1, [event], graph);
    expect(perception.events).toHaveLength(0);
  });

  it('感知转文本', () => {
    const event: SimulationEvent = {
      id: 'evt-001',
      round: 1,
      type: 'action',
      actor: 0,
      action: 'create_post',
      targets: [],
      payload: { content: '测试内容', topic: '测试话题' },
      visibility: 'public',
      intensity: 0.8,
      timestamp: Date.now(),
    };

    const perception = gossip.computePerception(1, 1, [event], graph);
    const text = gossip.perceptionToText(perception);

    expect(text).toContain('感知到的事件');
    expect(text).toContain('Agent 0');
  });
});

// ── StrategyGene 测试 ──

describe('StrategyGenePool', () => {
  let pool: StrategyGenePool;

  beforeEach(() => {
    pool = new StrategyGenePool();
  });

  it('添加和获取基因', () => {
    pool.addGene({
      trigger: 'create_post 场景',
      failure: '',
      solution: '发长文',
      boundary: '适用于发帖',
      successRate: 0.8,
      genre: 'xuanhuan',
    });

    const genes = pool.getApplicableGenes('create_post 场景', 'xuanhuan');
    expect(genes).toHaveLength(1);
    expect(genes[0]!.successRate).toBe(0.8);
  });

  it('基因使用结果更新成功率', () => {
    const gene = pool.addGene({
      trigger: 'test',
      failure: '',
      solution: 'test',
      boundary: 'test',
      successRate: 0.5,
    });

    // 记录成功使用
    pool.recordUsage(gene.id, true);
    const updated = pool.getApplicableGenes('test');
    expect(updated[0]!.successRate).toBeGreaterThan(0.5);
    expect(updated[0]!.usageCount).toBe(1);
  });

  it('按成功率排序', () => {
    pool.addGene({ trigger: 'test', failure: '', solution: 'a', boundary: 'a', successRate: 0.3 });
    pool.addGene({ trigger: 'test', failure: '', solution: 'b', boundary: 'b', successRate: 0.9 });
    pool.addGene({ trigger: 'test', failure: '', solution: 'c', boundary: 'c', successRate: 0.6 });

    const genes = pool.getApplicableGenes('test', undefined, 0.5);
    expect(genes.length).toBeGreaterThanOrEqual(2);
    // 高成功率排在前面
    expect(genes[0]!.successRate).toBeGreaterThanOrEqual(genes[1]!.successRate);
  });

  it('基因池容量限制', () => {
    const smallPool = new StrategyGenePool(5);
    for (let i = 0; i < 10; i++) {
      smallPool.addGene({
        trigger: `test-${i}`,
        failure: '',
        solution: `solution-${i}`,
        boundary: 'test',
        successRate: Math.random(),
      });
    }
    const stats = smallPool.getStats();
    expect(stats.total).toBeLessThanOrEqual(5);
  });
});

describe('StrategyGeneExtractor', () => {
  let extractor: StrategyGeneExtractor;

  beforeEach(() => {
    extractor = new StrategyGeneExtractor();
  });

  it('从仿真结果提取策略基因', () => {
    const events = [
      { actor: 1, action: 'create_post', targets: [], success: true, context: '长文成功' },
      { actor: 2, action: 'create_post', targets: [], success: true, context: '长文成功' },
      { actor: 3, action: 'create_post', targets: [], success: false, context: '短文失败' },
    ];

    const genes = extractor.extractFromRound(events, 'xuanhuan');
    expect(genes.length).toBeGreaterThan(0);

    // 应该有成功基因
    const successGene = genes.find((g) => g.successRate > 0.5);
    expect(successGene).toBeDefined();
  });
});
