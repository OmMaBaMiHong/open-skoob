import type { DecisionOutcome } from "./port.js";
import { MEMORY_DECISION_DEFAULTS, type MemoryDecisionConfig } from "./config.js";

/**
 * 召回停止判定——移植自 Jev-Mem 的 stopping 机制（jev_mem_retrieval.py:90-105）：
 * 在「即将真正交给下游的那份证据」上判定，而不是中间状态。
 * 判定式：证据充分 = sufficient ≥ 阈值 且 missing < 间隙 且 contradiction < 间隙；
 * continue_useful < 间隙 → 再查无益；轮数达上限强制停。
 */

export type RecallAction =
  | "unavailable"
  | "stop_sufficient"
  | "stop_unhelpful"
  | "stop_round_limit"
  | "continue";

export interface RecallReassess {
  readonly action: RecallAction;
  readonly sufficient: number;
  readonly missing: number;
  readonly contradiction: number;
  readonly continueUseful: number;
}

/** outcome 为 null（决策口不可用）时返回 unavailable，调用方保持现状单轮行为并显式记账。 */
export function decideRecallContinuation(
  outcome: DecisionOutcome | null,
  roundsUsed: number,
  config: MemoryDecisionConfig = MEMORY_DECISION_DEFAULTS,
): RecallReassess {
  if (!outcome) {
    return { action: "unavailable", sufficient: NaN, missing: NaN, contradiction: NaN, continueUseful: NaN };
  }
  const sufficient = outcome.probabilities.evidence_sufficient ?? NaN;
  const missing = outcome.probabilities.missing_evidence ?? NaN;
  const contradiction = outcome.probabilities.contradiction ?? NaN;
  const continueUseful = outcome.probabilities.continue_useful ?? NaN;
  const sufficientEnough = sufficient >= config.evidenceSufficientThreshold
    && missing < config.evidenceGapThreshold
    && contradiction < config.evidenceGapThreshold;
  if (sufficientEnough) {
    return { action: "stop_sufficient", sufficient, missing, contradiction, continueUseful };
  }
  if (continueUseful < config.evidenceGapThreshold) {
    return { action: "stop_unhelpful", sufficient, missing, contradiction, continueUseful };
  }
  if (roundsUsed >= config.maxRecallRounds) {
    return { action: "stop_round_limit", sufficient, missing, contradiction, continueUseful };
  }
  return { action: "continue", sufficient, missing, contradiction, continueUseful };
}
