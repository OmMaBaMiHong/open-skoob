/**
 * 小说创建策略(独立策略文件,前端/后端共用)。
 *
 * 两种档位(2026-08-21 定案,普通编排已移除):
 * - fast    :普通六师编排,逐步生成设定和正文,不跑天衍仿真。
 * - simulate:长篇小说·世界模拟引擎。先跑天衍流水线(种子图谱+72轮仿真),
 *            simDir/graphId 透传七步,每步消费推演产物(推演优先,会员卖点)。
 *            chapter_plan/chapter_write 走 cycleAgent executor(B)。
 */
export type CreationStrategy = "fast" | "simulate";

/** 策略展示信息(前端确认卡/入口用)。 */
export interface CreationStrategyInfo {
  readonly id: CreationStrategy;
  readonly label: string;
  readonly en: string;
  readonly description: string;
  /** 是否需要会员。 */
  readonly memberOnly: boolean;
}

export const CREATION_STRATEGIES: ReadonlyArray<CreationStrategyInfo> = [
  {
    id: "fast",
    label: "快速直出",
    en: "Fast",
    description: "六师参与意图卡、大纲和正文等完整流程，不进行天衍仿真。",
    memberOnly: false,
  },
  {
    id: "simulate",
    label: "长篇小说·世界模拟引擎",
    en: "World Simulation Engine",
    description: "先构建活世界(天衍72轮仿真+图谱),再进七步编排,每步消费推演产物。世界越写越活。",
    memberOnly: true,
  },
];

export function getCreationStrategyInfo(id: string): CreationStrategyInfo | undefined {
  return CREATION_STRATEGIES.find((s) => s.id === id);
}

export function isCreationStrategy(value: unknown): value is CreationStrategy {
  return value === "fast" || value === "simulate";
}

/** 未指定策略使用 fast，保留正常编排，不启用仿真。 */
export function normalizeCreationStrategy(raw: unknown): CreationStrategy {
  return raw === "simulate" ? "simulate" : "fast";
}

/** 该策略是否走六步 harness。 */
export function usesOrchestration(strategy: CreationStrategy): boolean {
  return strategy === "fast" || strategy === "simulate";
}

/** 该策略是否跑天衍仿真流水线(种子图谱+推演)。 */
export function usesSimulation(strategy: CreationStrategy): boolean {
  return strategy === "simulate";
}
