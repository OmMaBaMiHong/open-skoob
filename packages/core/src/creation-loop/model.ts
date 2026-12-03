import type { WorkflowPlan, WorkflowStepPlan } from "../workflow/contracts.js";
import type { Platform } from "../models/book.js";
import { requestThinkingOverride } from "../llm/thinking-policy.js";

export type CreationApprovalPolicy = "review" | "auto";

/**
 * 待选书名的个数 —— 全链路唯一定义。
 *
 * 这个数原来在三处各写一份：书名简介 Skill 的文案、creation-foundation 的
 * 阶段提示词、以及意图卡那次独立的候选生成（还自带一个 slice 截断）。
 * 三处当时恰好都是 3，但没有任何机制保证下次一起改。Skill 里现在只写规则
 * 「未带确认书名时生成候选」，个数由调用方按本常量注入。
 */
export const TITLE_CANDIDATE_COUNT = 3;

export type CreationLoopStepType =
  | "intent"
  | "worldview"
  | "title_synopsis"
  | "outline"
  | "chapter_plan"
  | "chapter_write";

export interface CreationLoopStartInput {
  readonly thinking?: boolean;
  readonly loopId: string;
  readonly bookId: string;
  readonly platform: Platform;
  readonly language: "zh" | "en";
  readonly inspiration: string;
  readonly genreId: string;
  readonly style: string;
  readonly templateIds: ReadonlyArray<string>;
  readonly promptRefs?: ReadonlyArray<{ kind: "prompt-template" | "prompt-template-once"; id: string }>;
  readonly targetChapters: number;
  readonly chapterWordCount: number;
  readonly approvalPolicy: CreationApprovalPolicy;
  /** Server-owned migration snapshot, copied from this book's actual persisted files. */
  readonly restoredSteps?: ReadonlyArray<{
    readonly id: string;
    readonly output: Readonly<Record<string, unknown>>;
    readonly sourceFiles: ReadonlyArray<string>;
    readonly chapterOutline?: { readonly memo: string; readonly path: string };
    readonly requiresReview?: boolean;
  }>;
  readonly continuationContext?: string;
  /** 创建策略：simulate 是仿真编排——
   * 步骤仿真必达(失败/缺失抛错中断);fast 直出不需要仿真(adapter 跳过)。 */
  readonly strategy?: "fast" | "simulate";
  /** 天衍推演产物 sim 目录(Phase 4 Task 6:outline/character/chapter_plan 步骤注入参考)。 */
  readonly tianyanSimDir?: string;
  /** 天衍图谱 graphId(chapter_write 结算后回写图谱,需求 §4 活文档)。 */
  readonly tianyanGraphId?: string;
  /** 意图卡(propose_action 确认卡):七步第①步直接复用,不重复 LLM。 */
  readonly intentCard?: {
    readonly title: string;
    readonly instruction: string;
    readonly coreConflict?: string;
  };
  /** 意图卡三选一:生成 3 个候选书名的回调(server 注入 LLM 实现;无则不生成候选)。 */
  readonly titleCandidates?: (instruction: string, genre: string) => Promise<string[]>;
  /** B 大纲前轻仿真:用世界观智能体跑几轮 → 冲突/事件素材摘要,注入大纲骨架 prompt。
   * server 注入(agent_cards → wonderwall 轻仿真);返回空串则骨架不带素材(不阻塞)。 */
  readonly preOutlineSimulation?: (input: {
    bookId: string;
    simDir: string;
    genre: string;
    instruction: string;
  }) => Promise<string>;
  /** B2 卷纲前仿真:骨架生成后、卷纲详纲前——先从骨架文本提取新智能体(同步),
   * 再跑几轮仿真 → 素材注入卷纲详纲 prompt(演化依据)。返回空串则详纲不带素材。 */
  readonly preVolumeSimulation?: (input: {
    bookId: string;
    simDir: string;
    genre: string;
    skeletonText: string;
  }) => Promise<string>;
  /** 步骤产出后仿真(文档 2.7):世界观 2 轮(验证基调)/角色 4 轮(角色互动)——素材落 simDir;
   * chapter_plan 产出后仅提取循环人物(不重复仿真——卷前 planCycle 已 18 轮)。 */
  readonly postStepSimulation?: (input: {
    bookId: string;
    simDir: string;
    stepType: "worldview" | "character" | "chapter_plan";
    /** 产出文本(chapter_plan 用——提取循环人物)。 */
    text?: string;
  }) => Promise<string>;
  /** 文档 2.7 正文行:每章前场景预演(3 轮)——当前章场景 + 智能体 → 预演素材,
   * 附入正文 tianyanContext(正文生成参考)。失败/无回调不阻塞正文。 */
  readonly preChapterSimulation?: (input: {
    bookId: string;
    simDir: string;
    chapterNumber: number;
    cyclePlanText: string;
  }) => Promise<string>;
}

// 角色设计独立步骤已移除:智能体 = 智能体(合二为一),由世界观/大纲的
// 结构化实体在每一步生成/增强,正文直接消费智能体画像。
const FOUNDATION_STEPS: ReadonlyArray<CreationLoopStepType> = [
  "intent",
  "worldview",
  "title_synopsis",
  "outline",
];

export const CREATION_LOOP_STEP_TYPES: ReadonlyArray<CreationLoopStepType> = [
  ...FOUNDATION_STEPS,
  "chapter_plan",
  "chapter_write",
];

const ADOPTED_CHAPTER_OUTLINES_ID = "adopted-chapter-outlines";

export function chapterWriterStep(input: Readonly<Record<string, unknown>>, chapter: number, planId: string, requiresReview: boolean): WorkflowStepPlan {
  return { id: `chapter_write-${chapter}`, type: "chapter_write", version: 1,
    input: { ...input, chapterNumber: chapter, chapterPlanStepId: planId }, requiresReview };
}

export function buildCreationLoopPlan(input: CreationLoopStartInput): WorkflowPlan {
  if (!Number.isInteger(input.targetChapters) || input.targetChapters <= 0) {
    throw new Error("Creation Loop targetChapters must be a positive integer.");
  }
  if (!Number.isInteger(input.chapterWordCount) || input.chapterWordCount < 1_000) {
    throw new Error("Creation Loop chapterWordCount must be an integer of at least 1000.");
  }
  if (input.approvalPolicy !== "review" && input.approvalPolicy !== "auto") {
    throw new Error("Creation Loop approvalPolicy must be review or auto.");
  }
  if (!isPlatform(input.platform)) {
    throw new Error("Creation Loop platform is unsupported.");
  }
  if (input.language !== "zh" && input.language !== "en") {
    throw new Error("Creation Loop language must be zh or en.");
  }

  const restored = new Map((input.restoredSteps ?? []).map(s => [s.id, s]));
  const earlierChapters = [...restored.values()].filter(s => /^chapter_write-[1-9]\d*$/.test(s.id))
    .sort((a, b) => Number(a.id.split("-")[1]) - Number(b.id.split("-")[1]));
  earlierChapters.forEach((s, index) => {
    if (s.id !== `chapter_write-${index + 1}`) throw new Error("Existing chapters must be contiguous from chapter 1.");
  });
  const nextChapter = earlierChapters.length + 1;
  const requiresReview = input.approvalPolicy === "review";
  const sharedInput = {
    ...((input.thinking ?? requestThinkingOverride()) === undefined ? {} : { thinking: input.thinking ?? requestThinkingOverride() }),
    bookId: input.bookId,
    platform: input.platform,
    language: input.language,
    inspiration: input.inspiration,
    genreId: input.genreId,
    style: input.style,
    templateIds: [...input.templateIds],
    ...(input.promptRefs?.length ? { promptRefs: input.promptRefs } : {}),
    targetChapters: input.targetChapters,
    chapterWordCount: input.chapterWordCount,
    approvalPolicy: input.approvalPolicy,
    ...(input.strategy ? { strategy: input.strategy } : {}),
    ...(input.intentCard ? { intentCard: input.intentCard } : {}),
    ...(input.tianyanSimDir ? { tianyanSimDir: input.tianyanSimDir } : {}),
    ...(input.tianyanGraphId ? { tianyanGraphId: input.tianyanGraphId } : {}),
    // 仿真回调必须随 step.input 透传——adapter(foundation/chapter_write/cycle_plan)
    // 从 execution.input.pre*Simulation 读取;不放进去则所有步骤仿真
    // (大纲前 48 轮/卷纲前 24 轮/正文前 6 轮)从未执行,智能体互动全黑盒。
    ...(input.preOutlineSimulation ? { preOutlineSimulation: input.preOutlineSimulation } : {}),
    ...(input.preVolumeSimulation ? { preVolumeSimulation: input.preVolumeSimulation } : {}),
    ...(input.postStepSimulation ? { postStepSimulation: input.postStepSimulation } : {}),
    ...(input.preChapterSimulation ? { preChapterSimulation: input.preChapterSimulation } : {}),
  };
  const steps: WorkflowStepPlan[] = FOUNDATION_STEPS.map((type) => ({
    id: type,
    type,
    version: 1,
    input: { ...sharedInput, ...(restored.has(type) ? { restoredStep: restored.get(type) } : {}) },
    // 书名简介已独立生成，和其他新产物一样遵循作者的确认策略。
    requiresReview: restored.has(type) ? restored.get(type)!.requiresReview === true : requiresReview,
  }));

  // 渐进式编排:只做当前步,没到那一步不预生成。
  // 卷与循环(chapter_plan)是循环卷级一次规划,只出现一次;
  // 正文(chapter_write)只预生成第 1 章,后续章由 chapter_write 完成后的
  // continuation 动态追加(插到 anchor 前),避免 500 章 × 2 个 step 刷屏。
  if (earlierChapters.length) {
    const outlines = earlierChapters.map((chapter, i) => ({
      chapter_num: i + 1, title: chapter.output.title, ...(chapter.chapterOutline ? { memo: chapter.chapterOutline.memo } : {}),
    }));
    const importedPlan = { id: ADOPTED_CHAPTER_OUTLINES_ID,
      output: { chapters: outlines, active_chapter: outlines[0] },
      sourceFiles: earlierChapters.flatMap(chapter => chapter.chapterOutline ? [chapter.chapterOutline.path] : chapter.sourceFiles),
    };
    steps.push({ id: importedPlan.id, type: "chapter_plan", version: 1,
      input: { ...sharedInput, chapterNumber: 1, restoredStep: importedPlan }, requiresReview: false });
    for (const { chapterOutline: _outline, ...step } of earlierChapters) {
      steps.push(chapterWriterStep({ ...sharedInput, restoredStep: step }, Number(step.id.split("-")[1]),
        importedPlan.id, step.requiresReview === true));
    }
  }
  if (nextChapter <= input.targetChapters) steps.push({
    id: `chapter_plan-${nextChapter}`,
    type: "chapter_plan",
    version: 1,
    input: { ...sharedInput, chapterNumber: nextChapter, ...(input.continuationContext ? { continuationContext: input.continuationContext } : {}) },
    requiresReview,
  });
  if (nextChapter <= input.targetChapters) steps.push(
    chapterWriterStep(sharedInput, nextChapter, `chapter_plan-${nextChapter}`, requiresReview),
  );
  // 章节追加锚点:terminal 步骤,每章写完的 continuation 把下一章插到它之前。
  steps.push({
    id: "anchor",
    type: "anchor",
    version: 1,
    input: {},
    requiresReview: false,
  });

  return {
    id: input.loopId,
    mode: "write",
    steps,
  };
}

function isPlatform(value: unknown): value is Platform {
  return value === "tomato" || value === "feilu" || value === "qidian" || value === "other";
}
