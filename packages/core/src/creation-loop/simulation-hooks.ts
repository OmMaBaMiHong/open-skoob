/**
 * 仿真 hooks 类型(server 注入——七步各步骤执行时自动跑仿真取素材)。
 * 与 workflow 步骤 input 解耦:经 simulation-hooks-registry 按 bookId 查询,
 * 不随 workflow plan 序列化(函数序列化即丢)。
 * 签名与 server 实现一致(server.ts 的 pre*Simulation)。
 */

/** 大纲前仿真:世界观智能体跑 N 轮 → 冲突/事件素材,返回摘要注入大纲 prompt。 */
export type PreOutlineSimulation = (input: {
  readonly checkpointKey?: string;
  readonly bookId: string;
  readonly signal?: AbortSignal;
  readonly simDir: string;
  readonly genre: string;
  readonly instruction: string;
}) => Promise<string>;

/** 卷纲前仿真:骨架文本 → 提取新智能体(同步) → 仿真 → 素材注入卷纲详纲。 */
export type PreVolumeSimulation = (input: {
  readonly bookId: string;
  readonly signal?: AbortSignal;
  readonly simDir: string;
  readonly genre: string;
  readonly skeletonText: string;
}) => Promise<string>;

/** 步骤后仿真:世界观(2 轮验证基调)/角色(4 轮互动)/卷纲(提取循环人物不仿真)。 */
export type PostStepSimulation = (input: {
  readonly bookId: string;
  readonly signal?: AbortSignal;
  readonly assertActive?: () => Promise<void>;
  readonly checkpoints?: import("../agents/agent-sync.js").AgentSyncJournal;
  readonly onAgentSyncResult?: (result: import("../agents/agent-sync.js").SyncResult) => void;
  readonly simDir: string;
  readonly stepType: "worldview" | "character" | "chapter_plan";
  /** chapter_plan 产出后提取循环人物的文本。 */
  readonly text?: string;
}) => Promise<string>;

/** 正文前场景预演:当前章场景+智能体 → 素材附入正文上下文。 */
export type PreChapterSimulation = (input: {
  readonly bookId: string;
  readonly signal?: AbortSignal;
  readonly simDir: string;
  readonly chapterNumber: number;
  readonly cyclePlanText: string;
  /** 正文仿真写图谱(章节级图谱 id;流水线延后时可能缺失,缺省跳过图谱写入)。 */
  readonly chapterSimGraphId?: string;
}) => Promise<string>;

export interface SimulationHooks {
  readonly preOutlineSimulation?: PreOutlineSimulation;
  readonly preVolumeSimulation?: PreVolumeSimulation;
  readonly postStepSimulation?: PostStepSimulation;
  readonly preChapterSimulation?: PreChapterSimulation;
}

/**
 * 阶段仿真被配置停用(天衍页算法配置 enabled=false)时由 hook 抛出——
 * adapter 捕获后跳过仿真直接生成(不是失败,是用户主动关闭该阶段仿真)。
 */
export class SimulationDisabledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SimulationDisabledError";
  }
}

/** A failed enrichment leaves the confirmed outline usable; cancellation still propagates. */
export function simulationFallback(error: unknown, signal?: AbortSignal): string {
  signal?.throwIfAborted();
  if (error instanceof Error && error.name === "AbortError") throw error;
  if (error instanceof SimulationDisabledError) return "";
  console.warn("[creation-loop] simulation unavailable; continuing with confirmed materials", error);
  return "预演本次未完成，没有新的预演素材。请依据已确认的世界观、章纲和已有材料继续，不要把此提示当作剧情事实。";
}
