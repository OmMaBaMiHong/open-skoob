import { stepSkillMarkdown } from './skill-loader.js';
import { LoopStep } from './creation-step.js';

// ---------------------------------------------------------------------------
// 全书大纲推演(全书大纲-Skill 原文结构,非自创):
// 输出 = 骨架索引 JSON(skill「输出格式」逐字段)+ 2-5 条剧情路径(对齐旧
// tianyan harvest.ts 实际字段)。路径引用已发生事件节点,禁止无因果循环与
// 重复路径(harvest assertAcyclic + uniquePaths 规则)。
// ---------------------------------------------------------------------------

// ── 骨架索引 JSON(skill「输出格式」系统要求结构)────────────────────

export interface StorySpine {
  protagonist_start: string; // 主角起点
  protagonist_end: string; // 主角终点
  ultimate_goal: string; // 终极目标
  ultimate_obstacle: string; // 终极阻碍
}

export interface StoryEngine {
  desire: string; // 欲望：主角持续追求什么
  pressure: string; // 压力源：什么力量持续阻止
  breakthrough: string; // 破局机制：主角靠什么独特方式破局
  failure_cost: string; // 失败代价
  feedback: string; // 反馈：结果如何自动生成下一轮冲突
  new_conflict_generator: string; // 新危机生成机制
}

export interface GrowthLadderEntry {
  dimension: 'ability' | 'resource' | 'status' | 'relationship' | 'cognition'; // 成长阶梯五线
  stage: string;
  condition: string; // 升级条件
  cost: string; // 成本
  limitation: string; // 限制
  showcase: string; // 展示场景
}

export interface PlotThread {
  name: string; // 主线/成长线/关系线/势力线/谜团线
  start: string; // 起点
  stage_nodes: string[]; // 阶段节点
  junction: string; // 交汇点
  resolution: string; // 终局
}

export interface ForeshadowPlanItem {
  id: string; // 唯一 ID
  plant: string; // 埋设内容
  visible_clues: string[]; // 可见线索
  misdirection: string; // 误导
  progress_nodes: string[]; // 推进节点
  resolve_by_chapter: number; // 最迟回收章节
  payoff: string; // 兑现收益
  overdue_handling: string; // 逾期处理
}

export interface GoldenThreeChapter {
  chapter_num: 1 | 2 | 3;
  hook: string; // 钩子 + 日常打破
  golden_finger: string; // 金手指展示
  conflict_intro: string; // 核心冲突引入
}

export interface EmotionCurveItem {
  cycle_index: number;
  buildup: string; // 铺垫期：压抑、积累、期待
  burst: string; // 爆发期：爽快、震惊、逆转
  settlement: string; // 结算期：满足、成长、新期待
  transition: string; // 过渡期：轻松、日常、伏笔
}

export interface MainCharacterRef {
  name: string;
  role: string;
  arc: string;
}

export interface SmallCycle {
  id: string; // 编号（如 1-A）
  chapter_range: string; // 10-15 章范围
  target_word_count: number; // 约 3 万字预算
  goal: string; // 目标
  escalation: string; // 升级
  reversal: string; // 反转
  climax: string; // 高潮
  settlement: string; // 结算
  next_hook: string; // 下一循环钩子
}

export interface BigCycle {
  id: string;
  chapter_range: string; // 连续章节范围
  target_word_count: number; // 约 10 万字预算
  goal: string; // 阶段目标
  obstacle: string; // 阻碍
  choice: string; // 核心选择
  cost: string; // 代价
  outcome: string; // 结果
  state_delta: string; // 状态变化
  next_hook: string; // 下一阶段入口
  small_cycle_ids: string[]; // 所属小循环
}

export interface PayoffLedgerItem {
  id: string; // 唯一 id
  content: string; // 伏笔内容（可验证的具体信息）
  scope: string;
  planted_chapter: number;
  progress_chapters: number[];
  expected_resolve_chapter: number;
  payoff: string; // 兑现收益
  status: 'planted' | 'progressing' | 'paid_off' | 'overdue';
}

/** 骨架索引 JSON(skill「输出格式」:不含 outline_document/markdown/full_text/content 长正文)。 */
export interface SkeletonIndex {
  logline: string; // 「一个[什么样的主角]，在[什么背景下]，面对[什么冲突]，最终[什么结局]」
  story_spine: StorySpine;
  core_selling_point: string;
  story_engine: StoryEngine;
  structure_template: string; // 结构模板类型（A-E）
  growth_ladder: GrowthLadderEntry[];
  plot_threads: PlotThread[];
  foreshadow_plan: ForeshadowPlanItem[];
  golden_three_chapters: GoldenThreeChapter[];
  emotion_curve: EmotionCurveItem[];
  main_characters: MainCharacterRef[];
  big_cycles: BigCycle[];
  small_cycles: SmallCycle[];
  payoff_ledger: PayoffLedgerItem[];
}

// ── 剧情路径(对齐旧 tianyan harvest.ts 实际字段)────────────────────

export interface ProjectedChanges {
  characters: string[];
  relationships: string[];
  world: string[];
  hooks: string[];
}

export interface HarvestPath {
  id: string; // harvest-path-N
  eventIds: string[]; // 引用已发生事件节点，非空
  summary: string;
  projectedChanges: ProjectedChanges;
  risks: string[];
}

/** 大纲推演输入事件节点(从小说图谱/剧情循环轮纲事件映射而来)。 */
export interface PathEventNode {
  id: string;
  kind: string; // belief_change / alliance / relationship_change / conflict / movement / resource_transfer / secret_revealed / ...
  summary: string;
  parentWorldEventIds: string[];
}

// ── 骨架索引 JSON 校验 ─────────────────────────────────────────────

// ── 剧情路径构建(移植旧 tianyan harvest.ts 语义)────────────────────

export function buildPlotPaths(input: {
  runId: string;
  metricSnapshotId: string;
  createdAt: string;
  events: readonly PathEventNode[];
  branchCount: number;
}): { version: 1; runId: string; metricSnapshotId: string; createdAt: string; paths: HarvestPath[] } {
  const { events, branchCount } = input;
  if (!Number.isInteger(branchCount) || branchCount < 2 || branchCount > 5) {
    throw new Error('Harvest branchCount must be an integer between 2 and 5.');
  }
  const meaningful = events.filter(
    (event) => !event.kind.includes('action_rejected') && hasMeaningfulDeltaLike(event.kind),
  );
  if (meaningful.length === 0) {
    throw new Error('Tianyan Harvest requires at least one meaningful event.');
  }
  const byId = new Map(meaningful.map((event) => [event.id, event]));
  for (const event of meaningful) {
    const missingParent = event.parentWorldEventIds.find((parentId) => !byId.has(parentId));
    if (missingParent) {
      throw new Error(`World event ${event.id} has missing parent ${missingParent}.`);
    }
  }
  assertAcyclic(meaningful);
  const childIds = new Set(meaningful.flatMap((event) => event.parentWorldEventIds));
  const leaves = meaningful.filter((event) => !childIds.has(event.id));
  const paths = leaves.map((leaf) => pathToRoot(leaf.id, byId));
  const uniquePaths = new Map(paths.map((path) => [path.join('\u0000'), path]));
  if (uniquePaths.size < branchCount) {
    throw new Error(
      `Tianyan checkpoint has only ${uniquePaths.size} causal paths, but ${branchCount} were requested.`,
    );
  }
  return {
    version: 1,
    runId: input.runId,
    metricSnapshotId: input.metricSnapshotId,
    createdAt: input.createdAt,
    paths: [...uniquePaths.values()].slice(0, branchCount).map((eventIds, index) => {
      const pathEvents = eventIds.map((eventId) => byId.get(eventId)!);
      return {
        id: `harvest-path-${index + 1}`,
        eventIds,
        summary: pathEvents.map((event) => event.summary).join(' -> '),
        projectedChanges: classifyChanges(pathEvents),
        risks: deriveRisks(pathEvents),
      };
    }),
  };
}

/** 非正史警告(模拟证据不是正史)。 */
export function renderPlotPathWarning(paths: readonly HarvestPath[]): string {
  const warning = '> 每个候选分支必须对应一条路径；这些是模拟证据，不是正史。';
  return [warning, '', ...paths.flatMap((path) => [
    `### ${path.id}`,
    `- eventIds: ${path.eventIds.join(', ')}`,
    `- 因果链: ${path.summary}`,
    `- 风险: ${path.risks.join('; ')}`,
    '',
  ])].join('\n').trimEnd();
}

function hasMeaningfulDeltaLike(kind: string): boolean {
  // 移植 harvest.hasMeaningfulDelta：action_rejected 已过滤；事件须有叙事分量。
  return !kind.includes('observation') && !kind.includes('noop');
}

function assertAcyclic(events: readonly PathEventNode[]): void {
  const byId = new Map(events.map((event) => [event.id, event]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (eventId: string): void => {
    if (visited.has(eventId)) return;
    if (visiting.has(eventId)) {
      throw new Error(`World event graph contains a cycle at ${eventId}.`);
    }
    visiting.add(eventId);
    for (const parentId of byId.get(eventId)!.parentWorldEventIds) visit(parentId);
    visiting.delete(eventId);
    visited.add(eventId);
  };
  for (const event of events) visit(event.id);
}

function pathToRoot(
  eventId: string,
  byId: ReadonlyMap<string, PathEventNode>,
): string[] {
  const event = byId.get(eventId)!;
  if (event.parentWorldEventIds.length === 0) return [event.id];
  if (event.parentWorldEventIds.length > 1) {
    throw new Error(`World event ${event.id} has multiple parents; Harvest requires explicit linear causal paths.`);
  }
  return [...pathToRoot(event.parentWorldEventIds[0]!, byId), event.id];
}

function classifyChanges(events: readonly PathEventNode[]): ProjectedChanges {
  return {
    characters: events
      .filter((event) => event.kind === 'belief_change')
      .map((event) => event.summary),
    relationships: events
      .filter((event) =>
        event.kind === 'alliance' ||
        event.kind === 'relationship_change' ||
        event.kind === 'conflict',
      )
      .map((event) => event.summary),
    world: events
      .filter((event) =>
        event.kind === 'movement' ||
        event.kind === 'resource_transfer' ||
        event.kind === 'secret_revealed',
      )
      .map((event) => event.summary),
    hooks: [],
  };
}

function deriveRisks(events: readonly PathEventNode[]): string[] {
  const risks = ['Simulation path must be reconciled with current canon before chapter planning.'];
  if (events.some((event) => event.kind === 'resource_transfer')) {
    risks.push('Resource ownership change may conflict with canonical inventory.');
  }
  if (events.some((event) => event.kind === 'relationship_change' || event.kind === 'alliance')) {
    risks.push('Relationship change requires character-motivation validation.');
  }
  return risks;
}

// ── skill 注入:生成骨架索引 ────────────────────────────────────────

export interface OutlineLlmClient {
  chatJson(
    messages: Array<{ role: 'system' | 'user'; content: string }>,
    options: { temperature: number; maxTokens?: number },
  ): Promise<unknown>;
}

export function buildOutlinePrompt(input: {
  titleSynopsis: string;
  worldview: string;
  knowledgeGraphContext: string;
  skillMarkdown: string;
}): string {
  return `为长篇小说生成全书大纲骨架索引 JSON。

书名与简介：
${input.titleSynopsis}

世界观设定：
${input.worldview}

小说图谱上下文（角色/势力/事件）：
${input.knowledgeGraphContext}

以下是硬约束 Skill 正文，输出必须完全遵循其中的「输出格式」章节，不得遗漏字段：

${input.skillMarkdown}

严格按照「输出格式」章节的结构输出骨架索引 JSON（logline/story_spine/core_selling_point/story_engine/structure_template/growth_ladder/plot_threads/foreshadow_plan/golden_three_chapters/emotion_curve/main_characters/big_cycles/small_cycles/payoff_ledger）。JSON 不得包含 outline_document、markdown、full_text、content 或任何长正文。只输出 JSON 对象。`;
}

export async function generateSkeletonIndex(input: {
  titleSynopsis: string;
  worldview: string;
  knowledgeGraphContext: string;
  llm: OutlineLlmClient;
  skillMarkdown?: string;
}): Promise<SkeletonIndex> {
  const skillMarkdown =
    input.skillMarkdown ?? (await stepSkillMarkdown(LoopStep.OUTLINE));
  const messages = [
    {
      role: 'system' as const,
      content:
        '你是长篇小说全书大纲设计专家。输出严格遵循给定 Skill 的「输出格式」，只输出 JSON。',
    },
    {
      role: 'user' as const,
      content: buildOutlinePrompt({
        titleSynopsis: input.titleSynopsis,
        worldview: input.worldview,
        knowledgeGraphContext: input.knowledgeGraphContext,
        skillMarkdown,
      }),
    },
  ];
  const result = await input.llm.chatJson(messages, { temperature: 0.6 });
  return result as SkeletonIndex;
}
