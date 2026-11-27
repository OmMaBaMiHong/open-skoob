/**
 * Director Mode — Mid-Simulation Event Injection（仿真中途事件注入）。
 * 1:1 翻译自 backend/scripts/director_events.py
 *
 * 提供基于文件的事件注入功能，用于运行中的仿真。
 * API 将事件写入 ``{sim_dir}/director_events.json``。
 * 仿真循环在每轮边界读取并消费它们。
 *
 * 事件类型（由调用方约定，Python 不做类型限制）：
 * - market_crash：市场崩盘
 * - viral_post：病毒式传播帖子
 * - celebrity_endorsement：名人代言
 * - news_breaking：突发新闻
 * 小说化新增（Phase 3）：
 * - escalation：局势升级
 * - reversal：反转
 * - revelation：揭示
 * - cliffhanger：章尾悬念
 * - foreshadow_payoff：伏笔兑现
 * - character_entrance：角色登场
 * - faction_shift：势力变动
 *
 * 注意：Python 原始实现是事件类型无关的 —— 它只处理 event_text 字符串。
 * 上述事件类型仅为调用方常用的语义分类，不影响核心逻辑。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// ── Marker（1:1 翻译自 Python 模块级常量）──────────────────────

const DIRECTOR_MARKER = '\n\n# BREAKING EVENT';

// ── 事件类型常量（语义分类，供调用方使用）────────────────────────

export const EventType = {
  MARKET_CRASH: 'market_crash',
  VIRAL_POST: 'viral_post',
  CELEBRITY_ENDORSEMENT: 'celebrity_endorsement',
  NEWS_BREAKING: 'news_breaking',
  ESCALATION: 'escalation',
  REVERSAL: 'reversal',
  REVELATION: 'revelation',
  CLIFFHANGER: 'cliffhanger',
  FORESHADOW_PAYOFF: 'foreshadow_payoff',
  CHARACTER_ENTRANCE: 'character_entrance',
  FACTION_SHIFT: 'faction_shift',
} as const;

export type EventType = typeof EventType[keyof typeof EventType];

export const NOVEL_EVENT_TYPES: readonly EventType[] = [
  EventType.ESCALATION,
  EventType.REVERSAL,
  EventType.REVELATION,
  EventType.CLIFFHANGER,
  EventType.FORESHADOW_PAYOFF,
  EventType.CHARACTER_ENTRANCE,
  EventType.FACTION_SHIFT,
];

// ── 事件记录接口 ────────────────────────────────────────────────

export interface DirectorEvent {
  id: string;
  event_text: string;
  submitted_at_round: number;
  injected_at_round: number | null;
  timestamp: string;
  event_type?: EventType;
}

// ── 内部辅助函数（1:1 翻译自 Python 模块级私有函数）─────────────

function eventsPath(simulationDir: string): string {
  return path.join(simulationDir, 'director_events.json');
}

function historyPath(simulationDir: string): string {
  return path.join(simulationDir, 'director_events_history.json');
}

function counterfactualPath(simulationDir: string): string {
  return path.join(simulationDir, 'counterfactual_injection.json');
}

/**
 * 通过 temp file + rename 原子写入 JSON。
 * 1:1 翻译自 Python _atomic_write_json(path, data)。
 */
function atomicWriteJson(filePath: string, data: unknown): void {
  const dirName = path.dirname(filePath);
  const tmpPath = path.join(
    dirName,
    `.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 10)}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // 忽略清理失败
    }
    throw e;
  }
}

/**
 * 将消费的事件追加到历史文件。
 * 1:1 翻译自 Python _append_history(simulation_dir, events)。
 */
function appendHistory(simulationDir: string, events: DirectorEvent[]): void {
  const filePath = historyPath(simulationDir);
  let history: DirectorEvent[] = [];
  if (fs.existsSync(filePath)) {
    try {
      history = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch {
      history = [];
    }
  }
  history.push(...events);
  atomicWriteJson(filePath, history);
}

/**
 * 将已排队的反事实规范转换为 director event（当其触发轮到达时）。
 *
 * Preset branches 和 /branch-counterfactual 端点将一次性规范写入
 * ``counterfactual_injection.json``。此函数在每轮开始时检查它，
 * 当 ``current_round >= trigger_round`` 时，将叙事作为 director event
 * 入队（与手动提交的事件一起消费）。
 * 幂等 —— 提升后文件会被重写为 ``"consumed": true``，不会第二次触发。
 *
 * 1:1 翻译自 Python _promote_counterfactual_if_due(simulation_dir, current_round)。
 */
function promoteCounterfactualIfDue(simulationDir: string, currentRound: number): void {
  const filePath = counterfactualPath(simulationDir);
  if (!fs.existsSync(filePath)) {
    return;
  }
  let spec: Record<string, unknown>;
  try {
    spec = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return;
  }
  if (typeof spec !== 'object' || spec === null || spec.consumed) {
    return;
  }
  const triggerRaw = spec.trigger_round;
  if (typeof triggerRaw !== 'number' || !Number.isFinite(triggerRaw)) {
    return;
  }
  const trigger = Math.floor(triggerRaw);
  const text = String(spec.injection_text || '').trim();
  if (trigger < 0 || !text || currentRound < trigger) {
    return;
  }

  const label = String(spec.label || 'counterfactual event');
  const eventText = `[COUNTERFACTUAL — ${label}] ${text}`;
  try {
    addEvent(simulationDir, eventText, currentRound);
  } catch {
    // 如果入队失败，我们仍然标记为已消费，以免重复触发。
  }
  spec.consumed = true;
  spec.consumed_at_round = currentRound;
  try {
    atomicWriteJson(filePath, spec);
  } catch {
    // 忽略写入失败
  }
}

// ── 模块级函数：1:1 翻译自 Python 模块级公开函数 ──────────────────

/**
 * 将事件排队，等待下一个轮边界注入。
 *
 * 1:1 翻译自 Python add_event(simulation_dir, event_text, round_num)。
 */
export function addEvent(
  simulationDir: string,
  eventText: string,
  roundNum: number,
  eventType?: EventType,
): DirectorEvent {
  const now = new Date();
  const event: DirectorEvent = {
    id: `evt_${now.toISOString().replace(/[-:TZ.]/g, '')}${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`,
    event_text: eventText,
    submitted_at_round: roundNum,
    injected_at_round: null,
    timestamp: now.toISOString(),
    ...(eventType ? { event_type: eventType } : {}),
  };

  const filePath = eventsPath(simulationDir);

  let pending: DirectorEvent[] = [];
  if (fs.existsSync(filePath)) {
    try {
      pending = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch {
      pending = [];
    }
  }

  pending.push(event);
  atomicWriteJson(filePath, pending);

  return event;
}

/**
 * 读取并清除所有待处理事件。由仿真循环在每轮开始时调用。
 *
 * 反事实注入（来自 /branch-counterfactual）在其 trigger_round 到达时
 * 被提升为 director event，因此它们通过与操作员提交事件相同的注入路径。
 *
 * 1:1 翻译自 Python consume_pending_events(simulation_dir, current_round)。
 */
export function consumePendingEvents(
  simulationDir: string,
  currentRound: number,
): DirectorEvent[] {
  promoteCounterfactualIfDue(simulationDir, currentRound);
  const filePath = eventsPath(simulationDir);

  if (!fs.existsSync(filePath)) {
    return [];
  }

  let pending: DirectorEvent[];
  try {
    pending = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return [];
  }

  if (!pending || pending.length === 0) {
    return [];
  }

  const consumed: DirectorEvent[] = [];
  for (const evt of pending) {
    evt.injected_at_round = currentRound;
    consumed.push(evt);
  }

  // 清空待处理队列
  atomicWriteJson(filePath, []);

  // 追加到历史
  appendHistory(simulationDir, consumed);

  return consumed;
}

/**
 * 返回此仿真的所有已注入事件（历史）。
 * 1:1 翻译自 Python get_event_history(simulation_dir)。
 */
export function getEventHistory(simulationDir: string): DirectorEvent[] {
  const filePath = historyPath(simulationDir);
  if (!fs.existsSync(filePath)) {
    return [];
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return [];
  }
}

/**
 * 返回已排队但尚未注入的事件。
 * 1:1 翻译自 Python get_pending_events(simulation_dir)。
 */
export function getPendingEvents(simulationDir: string): DirectorEvent[] {
  const filePath = eventsPath(simulationDir);
  if (!fs.existsSync(filePath)) {
    return [];
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return [];
  }
}

/**
 * 返回已注入的事件总数（来自历史记录）。
 * 1:1 翻译自 Python get_event_count(simulation_dir)。
 */
export function getEventCount(simulationDir: string): number {
  return getEventHistory(simulationDir).length;
}

/**
 * 将突发事件注入到 agent 的 system message 中。
 * 使用与 inject_cross_platform_context 相同的 marker-replace 模式。
 *
 * 1:1 翻译自 Python inject_director_event_context(agent, event_text)。
 */
export function injectDirectorEventContext(agent: any, eventText: string): void {
  const content: string = agent.systemMessage.content;

  // 如果存在之前的 director event 区块，则移除
  const markerPos = content.indexOf(DIRECTOR_MARKER);
  let cleaned = content;
  if (markerPos !== -1) {
    const nextMarker = content.indexOf('\n\n# ', markerPos + DIRECTOR_MARKER.length);
    if (nextMarker !== -1) {
      cleaned = content.slice(0, markerPos) + content.slice(nextMarker);
    } else {
      cleaned = content.slice(0, markerPos);
    }
  }

  const eventBlock = (
    `${DIRECTOR_MARKER}\n` +
    `BREAKING: ${eventText}\n` +
    `This is a major new development that just occurred. ` +
    `React to this information in your next action — ` +
    `it may change your stance, trading behavior, or what you post about.`
  );

  agent.systemMessage.content = cleaned + eventBlock;
}

// ── DirectorEvents 类 ──────────────────────────────────────────

export class DirectorEvents {
  /**
   * Director Mode 事件注入器。
   *
   * Python 原始模块只有函数，没有类。
   * 这里包装成类，同时保留所有原始函数的 1:1 翻译。
   */

  /**
   * 加载仿真目录中的待处理事件列表。
   *
   * 1:1 翻译自 Python get_pending_events(simulation_dir)。
   */
  loadEvents(simDir: string): DirectorEvent[] {
    return getPendingEvents(simDir);
  }

  /**
   * 判断在当前轮是否应该注入事件。
   *
   * 当事件列表非空时返回 true。
   * 这是 consume_pending_events 的轻量级检查版本，
   * 不会消费或清除事件。
   */
  shouldInject(_round: number, events: DirectorEvent[]): boolean {
    return Array.isArray(events) && events.length > 0;
  }

  /**
   * 将单个事件注入到一组 agent 的 system message 中。
   *
   * 1:1 翻译自 Python inject_director_event_context，扩展为对多个 agent 执行。
   * 返回注入的事件文本（便于日志记录）。
   */
  injectEvent(agents: Array<any>, event: DirectorEvent, _round: number): string {
    const eventText = event.event_text;
    for (const agent of agents) {
      try {
        injectDirectorEventContext(agent, eventText);
      } catch {
        // best-effort：单个 agent 注入失败不影响其他 agent
        continue;
      }
    }
    return eventText;
  }

  /**
   * 消费所有待处理事件（1:1 翻译自 Python consume_pending_events）。
   */
  consumePending(simulationDir: string, currentRound: number): DirectorEvent[] {
    return consumePendingEvents(simulationDir, currentRound);
  }

  /**
   * 添加事件到队列（1:1 翻译自 Python add_event）。
   */
  addEvent(
    simulationDir: string,
    eventText: string,
    roundNum: number,
    eventType?: EventType,
  ): DirectorEvent {
    return addEvent(simulationDir, eventText, roundNum, eventType);
  }

  /**
   * 获取事件历史（1:1 翻译自 Python get_event_history）。
   */
  getEventHistory(simulationDir: string): DirectorEvent[] {
    return getEventHistory(simulationDir);
  }

  /**
   * 获取事件总数（1:1 翻译自 Python get_event_count）。
   */
  getEventCount(simulationDir: string): number {
    return getEventCount(simulationDir);
  }
}

export { DIRECTOR_MARKER, eventsPath, historyPath, atomicWriteJson };
