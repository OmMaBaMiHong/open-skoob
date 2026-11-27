/**
 * 天衍引擎(Tianyan)客户端契约。
 *
 * 与 studio 中已存在的 TianyanPipelineFactory 端口保持一致(见
 * packages/studio/src/api/tianwang-runtime.ts),把"避免直接依赖
 * tianyan-engine"的既有约定提升为正式契约包。
 */

export interface TianyanInitialPipelineInput {
  readonly seedText: string;
  readonly requirement: string;
}

export interface TianyanInitialPipelineResult {
  readonly simDir: string;
  readonly graphId: string;
  readonly simulationId: string;
}

export interface TianyanPlanCycleInput {
  readonly simDir: string;
  readonly outlineContext: string;
  readonly activeChapterNum: number;
  readonly targetChapters?: number;
  /** 作者驳回意见:据此重规划当前卷。 */
  readonly reviewFeedback?: string;
}

export interface TianyanPlanCycleResult {
  readonly ok: boolean;
  readonly message?: string;
}

export interface TianyanEnhanceGraphInput {
  readonly graphId: string;
  readonly text: string;
}

/**
 * 天衍创作流水线端口(本体生成→建图→仿真→循环卷规划→活文档 NER 合并)。
 * - Local adapter:包装 @skoob/tianyan 引擎。
 * - Remote adapter:调用天衍云 API(付费,API Key 计量)。
 */
export interface TianyanPipelinePort {
  runInitialPipeline(input: TianyanInitialPipelineInput): Promise<TianyanInitialPipelineResult>;
  planCycle(input: TianyanPlanCycleInput): Promise<TianyanPlanCycleResult>;
  enhanceGraph(input: TianyanEnhanceGraphInput): Promise<void>;
}
