import type { CreationStrategy } from "./creation-strategies.js";

/**
 * 编排治理策略(独立策略文件——六师 Harness 总工程下的执行策略)。
 *
 * 六师(BaseAgent 执行体系)是总工程:Plan → Writer → Normalize → Audit → Revise
 * → Persist → Memory → Fact 统一治理框架。此文件定义"编排策略"——按会员/档位
 * 选择执行流程(普通长篇 vs 仿真编排):
 *
 * - standard(普通长篇/免费):完整分步编排；每章 composer 编排上下文 → writer 写草稿
 *   → normalize 字数治理 → audit 审计 → revise 修订 → persist 落盘
 *   → memory 记忆索引 → facts 真相文件。参考实现 原生每章流程。
 * - simulated(仿真编排/会员):七步 Plan——intent → 世界观+简介 → 大纲 → 角色
 *   → 卷与循环 → 正文——每步/每章都过治理链(增强),并消费天衍推演产物。
 *   七步是编排框架下的一个策略(不是独立流水线),治理链由六师框架统一提供。
 */
export type OrchestrationStrategyId = "standard" | "simulated";

/** 治理链开关(六师框架的每章/每步治理)。 */
export interface OrchestrationGovernance {
  /** 字数/长度治理(LengthNormalizer——超/不足调整到目标)。 */
  readonly normalize: boolean;
  /** 规则/连续性审计(ContinuityAuditor + auditFoundationOutput 规则化审校)。 */
  readonly audit: boolean;
  /** 按审计/反馈修订(Reviser——审计不过或作者驳回 → 定向修订)。 */
  readonly revise: boolean;
  /** 记忆索引(syncNarrativeMemoryIndex——跨章上下文记忆)。 */
  readonly memory: boolean;
  /** 事实历史/真相文件(truth files——已确立设定的权威来源)。 */
  readonly facts: boolean;
}

export interface OrchestrationStrategy {
  readonly id: OrchestrationStrategyId;
  readonly label: string;
  /** 治理链开关(六师框架统一执行)。 */
  readonly governance: OrchestrationGovernance;
  /** 两种策略都走完整 Plan；只有仿真策略额外调用天衍。 */
  readonly sevenStepPlan: boolean;
  /** 是否消费天衍推演产物(仿真编排=先跑天衍流水线,每步推演优先)。 */
  readonly simulation: boolean;
}

export const ORCHESTRATION_STRATEGIES: Readonly<Record<OrchestrationStrategyId, OrchestrationStrategy>> = {
  /** 普通长篇(免费/默认):完整分步编排，保留六师治理。 */
  standard: {
    id: "standard",
    label: "普通长篇",
    governance: {
      normalize: true,
      audit: true,
      revise: true,
      memory: true,
      facts: true,
    },
    sevenStepPlan: true,
    simulation: false,
  },
  /** 仿真编排(会员):七步 Plan + 天衍推演,每步/每章过治理链(增强)。 */
  simulated: {
    id: "simulated",
    label: "仿真编排",
    governance: {
      normalize: true,
      audit: true,
      revise: true,
      memory: true,
      facts: true,
    },
    sevenStepPlan: true,
    simulation: true,
  },
};

/** 按创建策略选编排策略:simulate→simulated(六步+推演);fast→standard(六步无推演)。 */
export function orchestrationStrategyFor(creationStrategy: CreationStrategy): OrchestrationStrategy {
  return creationStrategy === "simulate"
    ? ORCHESTRATION_STRATEGIES.simulated
    : ORCHESTRATION_STRATEGIES.standard;
}

export function isOrchestrationStrategy(value: unknown): value is OrchestrationStrategyId {
  return value === "standard" || value === "simulated";
}
