/**
 * 记忆决策阈值集中地（业务口径禁止散落硬编码）。
 * 初始值对照 Jev-Mem 论文 profile 口径（config/jev_mem.json），后续按评测基线调参。
 * 调用数/墙钟上限对照 Jev-Mem 检索控制器的硬预算（LLM 决策 ≤16 次、墙钟 ≤15s）：
 * 超哪个都停，停因记进 trace，不许无上限地在写章关键路径上烧调用。
 */
export const MEMORY_DECISION_DEFAULTS = {
  /** 召回停止：证据充分线（对照 evidence_sufficient_threshold=0.95）。 */
  evidenceSufficientThreshold: 0.95,
  /** 召回停止：缺失/矛盾上限，且 continue_useful 低于它即「再查无益」（对照 continue_threshold=0.15）。 */
  evidenceGapThreshold: 0.15,
  /** 召回最多轮数（含首轮）。 */
  maxRecallRounds: 2,
  /** 单次召回最多决策调用数（每轮判停一次；首轮之后才会判）。 */
  recallMaxDecisionCalls: 2,
  /** 单次召回（含决策与追加检索）墙钟上限，毫秒。 */
  recallWallClockMs: 20_000,
  /** 召回输出条数（进上下文的派生提示上限）。 */
  recallResultLimit: 6,
  /** 每个追加轮为「新召回」预留的名额（否则首轮满额时追加轮永远进不了 top-N）。 */
  recallReservedSlotsPerRound: 2,
  /** 事实冲突：动作阈值（过时打戳/冗余跳过），对照 consolidation_threshold=0.85。 */
  factActionThreshold: 0.85,
  /** 事实冲突：单条新事实最多比对的既有事实候选数（对照 candidate_top_k=10，批量模式收窄）。 */
  factCandidateLimit: 5,
  /** 事实冲突：一次批量决策调用最多携带的新事实条数（命题数 = 条数 × 候选 × 3）。 */
  factsPerDecisionCall: 4,
  /** 事实冲突：单次结算最多决策调用数；超出的新事实照常按权威写入，并显式记为未判定。 */
  factMaxDecisionCalls: 3,
  /** 事实冲突：单次结算判定墙钟上限，毫秒。 */
  factWallClockMs: 120_000,
} as const;

export type MemoryDecisionConfig = { readonly [K in keyof typeof MEMORY_DECISION_DEFAULTS]: number };
