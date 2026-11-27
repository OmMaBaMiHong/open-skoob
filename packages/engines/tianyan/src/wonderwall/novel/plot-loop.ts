import { stepSkillMarkdown } from './skill-loader.js';
import { LoopStep } from './creation-step.js';

// ---------------------------------------------------------------------------
// 循环卷语义(卷与循环-Skill 原文,非自创):
// 一轮 = 一个循环卷,固定产出唯一轮纲、完整章节目录、逐章摘要和状态锚点;
// 只为当前 active_chapter 生成完整章纲。目录与摘要一次性确认,正文只能顺序消费。
// ---------------------------------------------------------------------------

/** 章尾钩子 13 式(skill「单章章纲钩子检查」原文列表)。 */
export const ENDING_HOOK_STYLES = [
  'sudden_revelation', // 突然揭示
  'urgent_crisis', // 紧急危机
  'unfinished_action', // 未完成动作
  'identity_reversal', // 身份反转
  'dilemma', // 两难抉择
  'mysterious_item', // 神秘物品
  'countdown', // 倒计时
  'promise_or_threat', // 承诺或威胁
  'mysterious_disappearance', // 离奇消失
  'hidden_meaning', // 隐藏含义
  'imagery_shift', // 意象变化
  'bookend_echo', // 首尾回声
  'reaction_gap', // 反应留白
] as const;

export type EndingHookStyle = (typeof ENDING_HOOK_STYLES)[number];

/** 循环卷轮纲(skill「输出格式」cycle 字段,逐项)。 */
export interface CycleOutline {
  id: string; // 稳定 ID
  index: number; // 轮次
  title: string;
  target_word_count: number; // 字数预算
  chapter_range: string; // 章节范围
  cycle_goal: string; // 目标
  core_conflict: string; // 核心矛盾
  start_state: string; // 起止状态
  end_state: string; // 起止状态
  escalations: string[]; // 升级
  midpoint_reversal: string; // 中段反转
  climax: string; // 高潮
  settlement: string; // 结算
  next_hook: string; // 下一轮钩子
  /** 卷（地图）锚定:本小循环发生的地域/场景容器(如中学/古镇/邮局)。 */
  volume?: {
    name: string; // 卷/地图名
    region: string; // 地域范围/场景清单
    factions?: string; // 该地图上的势力/地盘
    constraints?: string; // 地图给事件的约束:禁地、规则、危险等级
  };
  /** 所属大循环:本小循环在大事件阶段中的位置。 */
  big_cycle?: {
    id: string;
    title: string;
    stage_goal: string; // 大循环阶段目标
    position: number; // 本小循环在大循环中的第几轮
    remaining_goal?: string; // 大循环剩余目标
  };
}

/** 章节目录项(skill「输出格式」chapters 每项)。非当前章只保留紧凑状态锚点。 */
export interface ChapterEntry {
  id: string;
  chapter_num: number;
  title: string;
  role_in_cycle: string; // 剧情职责
  target_emotion: string; // 目标情绪
  summary: string; // 一句 24-60 字
  purpose: string; // 本章目的
  core_event: string; // 核心事件
  state_delta: string; // 状态变化(事件/信息/关系/资源/能力/身份/代价至少一项)
  ending_hook: EndingHookStyle; // 章尾钩子 13 式
  next_chapter_bridge: string; // 下章衔接
}

/** 五段因果链(章纲 five_part_arc)。 */
export interface FivePartArc {
  stage: number; // 1-5
  cause: string;
  action: string;
  consequence: string;
}

/** 场景序列。 */
export interface ChapterScene {
  beat: string;
  characters: string[];
  location: string;
  outcome: string;
}

/** 章纲伏笔(skill「输出格式」active_chapter foreshadow)。 */
export interface ChapterForeshadow {
  payoff_id: string; // 锚定全书大纲骨架索引 payoff_ledger 的唯一 id
  content: string;
  progress: string; // 本章埋设/推进/回收
  status: 'planted' | 'progressing' | 'paid_off';
}

/** active_chapter 完整章纲(skill「输出格式」,供正文执行器直接消费)。 */
export interface ActiveChapterOutline {
  chapter_id: string;
  chapter_num: number;
  purpose: string; // 目的
  pov: string; // POV
  opening_hook: string; // 章首钩子
  five_part_arc: FivePartArc[]; // 五段因果链
  scenes: ChapterScene[]; // 场景序列
  protagonist_reaction: string; // 主角反应与思考
  bystander_feedback: string; // 旁人反馈
  reversal: string; // 反转或意外
  payoff: string; // 核心兑现
  gain_review: string; // 收获盘点
  state_changes: string[]; // 状态变化
  foreshadow: ChapterForeshadow | null; // 伏笔
  ending_hook: EndingHookStyle; // 章尾钩子
  hook_reason: string; // 钩子由本章因果产生的原因(禁止强行截断)
}

/** 循环卷顶层结构(skill「输出格式」:cycle、chapter_range、chapters、active_chapter,可附加 diagnostics)。 */
export interface CyclePlan {
  cycle: CycleOutline;
  chapter_range: string;
  chapters: ChapterEntry[]; // 必须有 10-15 项(或最后余量)
  active_chapter: ActiveChapterOutline;
  diagnostics?: string[]; // OASIS 诊断,附着为规划资产,不创建独立作者步骤
}

// ---------------------------------------------------------------------------
// 循环卷推进状态(执行规范:正文确认持久化后 → awaiting_next_cycle)
// ---------------------------------------------------------------------------

export type CycleStatus =
  | 'planning'
  | 'writing'
  | 'confirmed'
  | 'awaiting_next_cycle';

const CYCLE_STATUS_ORDER: readonly CycleStatus[] = [
  'planning',
  'writing',
  'confirmed',
  'awaiting_next_cycle',
];

export function nextCycleStatus(current: CycleStatus): CycleStatus {
  const index = CYCLE_STATUS_ORDER.indexOf(current);
  if (index < 0 || index + 1 >= CYCLE_STATUS_ORDER.length) {
    throw new Error(`无法从状态 ${current} 推进循环卷`);
  }
  return CYCLE_STATUS_ORDER[index + 1];
}

export const CYCLE_MIN_CHAPTERS = 10;
export const CYCLE_MAX_CHAPTERS = 15;
export const CYCLE_MIN_SUMMARY_LEN = 24;
export const CYCLE_MAX_SUMMARY_LEN = 60;

export function isEndingHookStyle(value: string): value is EndingHookStyle {
  return (ENDING_HOOK_STYLES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

export function validateChapterSummary(summary: string, chapterNum: number): void {
  const len = summary.trim().length;
  if (len < CYCLE_MIN_SUMMARY_LEN || len > CYCLE_MAX_SUMMARY_LEN) {
    throw new Error(
      `第 ${chapterNum} 章摘要必须为 24-60 字（当前 ${len} 字）`,
    );
  }
}

export function validateCyclePlan(plan: CyclePlan, options?: { allowShortCycle?: boolean }): void {
  const { cycle, chapters, active_chapter: active } = plan;
  const chapterCount = chapters.length;
  // 短篇/末轮:目标不足 10 章时,一个短循环(2-9 章)是合法的最后余量。
  // 长篇小说循环仍要求 10-15 章。
  const min = options?.allowShortCycle ? 2 : CYCLE_MIN_CHAPTERS;
  if (chapterCount < min || chapterCount > CYCLE_MAX_CHAPTERS) {
    throw new Error(`章节目录必须有 ${min}-15 项（当前 ${chapterCount} 项）`);
  }
  const start = chapters[0].chapter_num;
  const end = chapters[chapterCount - 1].chapter_num;
  for (let i = 0; i < chapterCount; i++) {
    const entry = chapters[i];
    if (entry.chapter_num !== start + i) {
      throw new Error(
        `章节范围必须连续无重叠无遗漏（第 ${i + 1} 项期望 ${start + i}，实际 ${entry.chapter_num}）`,
      );
    }
    validateChapterSummary(entry.summary, entry.chapter_num);
    if (!isEndingHookStyle(entry.ending_hook)) {
      throw new Error(`第 ${entry.chapter_num} 章章尾钩子不是 13 式之一`);
    }
  }
  for (const [key, label] of [
    ['cycle_goal', '目标'],
    ['core_conflict', '核心矛盾'],
    ['start_state', '起始状态'],
    ['end_state', '结束状态'],
    ['climax', '高潮'],
    ['settlement', '结算'],
    ['next_hook', '下一轮钩子'],
  ] as const) {
    if (!String(cycle[key] ?? '').trim()) {
      throw new Error(`循环卷缺少必含字段「${label}」(${key})`);
    }
  }
  if (!Array.isArray(cycle.escalations) || cycle.escalations.length === 0) {
    throw new Error('循环卷缺少「升级」清单');
  }
  if (active.five_part_arc.length !== 5) {
    throw new Error(`章纲五段因果链必须恰好 5 段（当前 ${active.five_part_arc.length} 段）`);
  }
  if (active.scenes.length === 0) {
    throw new Error('章纲缺少场景序列');
  }
  for (const [key, label] of [
    ['purpose', '目的'],
    ['pov', 'POV'],
    ['opening_hook', '章首钩子'],
    ['protagonist_reaction', '主角反应'],
    ['bystander_feedback', '旁人反馈'],
    ['reversal', '反转或意外'],
    ['payoff', '核心兑现'],
    ['gain_review', '收获盘点'],
    ['hook_reason', '章尾钩子因果说明'],
  ] as const) {
    if (!String(active[key] ?? '').trim()) {
      throw new Error(`章纲缺少必含字段「${label}」(${key})`);
    }
  }
}

export function validatePayoffRefs(
  plan: CyclePlan,
  payoffLedger: ReadonlyArray<{ id: string }>,
): void {
  const ids = new Set(payoffLedger.map((entry) => entry.id));
  const foreshadow = plan.active_chapter.foreshadow;
  if (foreshadow && !ids.has(foreshadow.payoff_id)) {
    throw new Error(`章纲伏笔引用了不存在的骨架索引条目 ${foreshadow.payoff_id}`);
  }
}

// ---------------------------------------------------------------------------
// skill 注入:生成循环卷
// ---------------------------------------------------------------------------

export interface CycleLlmClient {
  chatJson(
    messages: Array<{ role: 'system' | 'user'; content: string }>,
    options: { temperature: number; maxTokens?: number },
  ): Promise<unknown>;
}

export function buildCyclePlanPrompt(
  outlineContext: string,
  activeChapterNum: number,
  skillMarkdown: string,
  shortCycle?: number,
  reviewFeedback?: string,
): string {
  const targetLabel = shortCycle
    ? `当前目标是短篇/末轮，直接规划 ${shortCycle} 章的完整循环`
    : "为长篇小说规划下一个循环卷（一轮 = 一个循环卷）";
  const chapterCountLabel = shortCycle
    ? `chapters 必须完整覆盖全部 ${shortCycle} 章目录与摘要`
    : "chapters 必须完整覆盖 10-15 章目录与摘要，不得只生成第一章";
  const feedbackBlock = reviewFeedback?.trim()
    ? `\n\n作者修改意见（驳回重规划，必须据此修正本卷）：\n${reviewFeedback.trim()}`
    : "";
  return `${targetLabel}。当前 active_chapter 章号为 ${activeChapterNum}。${feedbackBlock}

全书大纲上下文：
${outlineContext}

以下是硬约束 Skill 正文，输出必须完全遵循其中的「输出格式」章节，不得遗漏字段：

${skillMarkdown}

严格按照「输出格式」章节的 JSON 结构输出（顶层只含 cycle、chapter_range、chapters、active_chapter，可附加 diagnostics），只输出 JSON 对象。${chapterCountLabel}。

每轮必须锚定卷（地图）与大循环：cycle.volume 说明本小循环发生在哪个地图/地域（如中学/古镇/邮局，含场景清单与地图约束），cycle.big_cycle 说明它属于哪个大事件阶段、处于第几轮。不得让事件发生在无地图的虚空里；若全书无卷/大循环概念，至少用 volume 写清事件场景。`;
}

export async function generateCyclePlan(input: {
  outlineContext: string;
  activeChapterNum: number;
  llm: CycleLlmClient;
  skillMarkdown?: string;
  /** 短篇/末轮:直接规划这个章数的完整循环(2-9 章),跳过 10-15 章硬约束。 */
  shortCycle?: number;
  /** 作者驳回意见:据此重规划当前卷(修订师在卷与循环子 Loop 出场)。 */
  reviewFeedback?: string;
}): Promise<CyclePlan> {
  const skillMarkdown =
    input.skillMarkdown ?? (await stepSkillMarkdown(LoopStep.CHAPTER_PLAN));
  const messages = [
    {
      role: 'system' as const,
      content:
        '你是长篇小说卷与循环规划专家。输出严格遵循给定 Skill 的「输出格式」，只输出 JSON。',
    },
    {
      role: 'user' as const,
      content: buildCyclePlanPrompt(
        input.outlineContext,
        input.activeChapterNum,
        skillMarkdown,
        input.shortCycle,
        input.reviewFeedback,
      ),
    },
  ];
  const result = await input.llm.chatJson(messages, { temperature: 0.6 });
  return result as CyclePlan;
}
