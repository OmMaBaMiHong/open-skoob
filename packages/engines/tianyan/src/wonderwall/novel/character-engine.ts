import { stepSkillMarkdown } from './skill-loader.js';
import { LoopStep } from './creation-step.js';

// ---------------------------------------------------------------------------
// CharacterContract — 字段名与角色设计-Skill「输出格式」章节一一对应(不新增自创字段)
// ---------------------------------------------------------------------------

export interface RelationshipDef {
  target: string;
  type: string; // conflict / alliance / intimacy / authority
  strength: number; // 0..1
  conflict: string;
}

export interface AbilityProgressionDef {
  stage: string;
  ability: string;
  limitation: string;
  cost: string;
  tactic: string;
  rule_conflict: string;
}

export interface RelationshipReversalDef {
  relation: string;
  initial_stance: string;
  interest_bond: string;
  first_test: string;
  reversal_event: string;
  new_stance: string;
}

export interface IdentityProgressionDef {
  private_identity: string;
  org_identity: string;
  social_identity: string;
  enemy_perception: string;
  public_image: string;
  volume: string;
}

export interface ContinuityAnchorDef {
  verbal_habit: string;
  unconscious_action: string;
  value_priority: string;
  fear_trigger: string;
  secret: string;
  moral_line: string;
}

export interface StageTrajectoryDef {
  big_cycle: number;
  small_cycle: number;
  chapter_range: string;
  stage_goal: string;
  active_choice: string;
  ability_gain: string;
  resource_gain: string;
  equipment_gain: string;
  identity_change: string;
  faction_change: string;
  allied_forces: string;
  hostile_forces: string;
  relationship_changes: string;
  cost_or_debt: string;
  evidence_chapters: string[];
}

export interface ThreeLayerTags {
  identity_tag: string; // 身份标签：外界首先看到的职业、地位和处境
  performance_tag: string; // 表现标签：角色主动展示给外界的行为模式
  core_tag: string; // 内核标签：角色真正的欲望、价值观和做事方式
  evidence: string; // 具体行为证明（禁止旁白宣布）
}

export interface CharacterContract {
  name: string;
  cast_role: string; // 剧情功能
  story_function: string; // 剧情功能（skill 输出格式字段）
  identity: string; // 身份
  faction: string; // 阵营
  outer_goal: string; // 外部目标
  inner_need: string; // 内在需求
  wound: string; // 创伤
  fear: string; // 恐惧
  flaw: string; // 缺陷
  misbelief: string; // 错误信念
  secret: string; // 秘密
  moral_line: string; // 底线
  ability: string; // 能力
  ability_cost: string; // 能力代价
  ability_source: string; // 能力获得方式
  ability_limits: string; // 能力限制
  world_rule_relation: string; // 与世界规则的关系
  speech_pattern: string; // 语言特征
  behavior_habit: string; // 行为习惯
  recognizable_detail: string; // 可识别细节
  relationships: RelationshipDef[]; // 核心关系
  conflicts: string; // 利益冲突
  arc_start: string; // 起点
  arc_midpoint: string; // 中点
  arc_climax: string; // 高潮
  arc_end: string; // 终点
  arc_triggers: string[]; // 关键触发事件
  tags: ThreeLayerTags;
  // 主角专属（skill「长篇主角深档案」）
  protagonist_statement?: string;
  core_desire?: string;
  decision_algorithm?: string;
  untouchable_line?: string;
  reader_anchor?: string;
  ability_progression?: AbilityProgressionDef[];
  relationship_reversals?: RelationshipReversalDef[];
  identity_progression?: IdentityProgressionDef[];
  continuity_anchors?: ContinuityAnchorDef[];
  stage_trajectory?: StageTrajectoryDef[];
}

export function isProtagonist(contract: CharacterContract): boolean {
  return Boolean(contract.protagonist_statement || contract.stage_trajectory);
}

// ---------------------------------------------------------------------------
// 三层标签反差人设法（skill「执行方法」原文语义）
// ---------------------------------------------------------------------------

export function validateThreeLayerTags(tags: ThreeLayerTags, name: string): void {
  if (!tags.identity_tag || !tags.performance_tag || !tags.core_tag) {
    throw new Error(`角色 ${name} 三层标签（身份/表现/内核）必须全部填写`);
  }
  const distinct = new Set([tags.identity_tag, tags.performance_tag, tags.core_tag]);
  if (distinct.size < 2) {
    throw new Error(`角色 ${name} 三层标签必须至少存在一处反差`);
  }
  if (!tags.evidence || tags.evidence.trim().length < 8) {
    throw new Error(`角色 ${name} 三层标签反差必须用具体行为证明，禁止旁白宣布`);
  }
}

// ---------------------------------------------------------------------------
// 角色契约校验（skill「必含信息」清单逐项）
// ---------------------------------------------------------------------------

const REQUIRED_BASE_FIELDS: Array<[keyof CharacterContract, string]> = [
  ['name', '姓名'],
  ['cast_role', '剧情功能'],
  ['identity', '身份'],
  ['faction', '阵营'],
  ['outer_goal', '外部目标'],
  ['inner_need', '内在需求'],
  ['wound', '创伤'],
  ['fear', '恐惧'],
  ['flaw', '缺陷'],
  ['misbelief', '错误信念'],
  ['moral_line', '底线'],
  ['secret', '秘密'],
  ['ability', '能力'],
  ['ability_cost', '能力代价'],
  ['speech_pattern', '语言特征'],
  ['behavior_habit', '行为习惯'],
  ['arc_start', '角色弧线起点'],
  ['arc_midpoint', '角色弧线中点'],
  ['arc_climax', '角色弧线高潮'],
  ['arc_end', '角色弧线终点'],
];

export function validateCharacterContract(contract: CharacterContract): void {
  for (const [key, label] of REQUIRED_BASE_FIELDS) {
    if (!String(contract[key] ?? '').trim()) {
      throw new Error(`角色契约缺少必含信息「${label}」(${key})`);
    }
  }
  if (contract.arc_triggers.length === 0) {
    throw new Error(`角色 ${contract.name} 角色弧线缺少关键触发事件`);
  }
  if (contract.relationships.length === 0) {
    throw new Error(`角色 ${contract.name} 缺少核心关系`);
  }
  validateThreeLayerTags(contract.tags, contract.name);
  if (isProtagonist(contract)) {
    for (const field of ['protagonist_statement', 'core_desire', 'decision_algorithm', 'untouchable_line', 'reader_anchor'] as const) {
      if (!String(contract[field] ?? '').trim()) {
        throw new Error(`主角 ${contract.name} 缺少深档案字段「${field}」`);
      }
    }
    if (!contract.ability_progression || contract.ability_progression.length === 0) {
      throw new Error(`主角 ${contract.name} 缺少能力演化表`);
    }
  }
}

// ---------------------------------------------------------------------------
// 关系演化：行动后更新核心关系强度与目标进度（skill「执行规范」）
// ---------------------------------------------------------------------------

export interface RelationshipAction {
  target: string;
  delta: number; // -1..1
}

export function evolveRelationships(
  contract: CharacterContract,
  actions: readonly RelationshipAction[],
): CharacterContract {
  const updated = { ...contract };
  updated.relationships = contract.relationships.map((relationship) => {
    const action = actions.find((item) => item.target === relationship.target);
    if (!action) {
      return relationship;
    }
    const strength = Math.min(1, Math.max(0, relationship.strength + action.delta));
    return { ...relationship, strength };
  });
  return updated;
}

// ---------------------------------------------------------------------------
// skill 注入：生成角色契约
// ---------------------------------------------------------------------------

export interface CharacterLlmClient {
  chatJson(
    messages: Array<{ role: 'system' | 'user'; content: string }>,
    options: { temperature: number; maxTokens?: number },
  ): Promise<unknown>;
}

export function buildCharacterGenerationPrompt(characterName: string, skillMarkdown: string): string {
  return `为一个长篇小说的角色建立角色档案。角色名：${characterName}。

以下是硬约束 Skill 正文，输出必须完全遵循其中的「输出格式」章节，不得遗漏字段：

${skillMarkdown}

严格按照「输出格式」章节的 JSON 结构输出（角色普通项 + 主角深档案项按 Skill 规定区分），只输出 JSON 对象。`;
}

export async function generateCharacterContract(input: {
  characterName: string;
  llm: CharacterLlmClient;
  protagonist?: boolean;
  skillMarkdown?: string;
}): Promise<CharacterContract> {
  const skillMarkdown =
    input.skillMarkdown ?? (await stepSkillMarkdown(LoopStep.CHARACTER));
  const messages = [
    {
      role: 'system' as const,
      content:
        '你是长篇小说角色设计专家。输出严格遵循给定 Skill 的「输出格式」，只输出 JSON。',
    },
    { role: 'user' as const, content: buildCharacterGenerationPrompt(input.characterName, skillMarkdown) },
  ];
  const result = await input.llm.chatJson(messages, { temperature: 0.6 });
  return result as CharacterContract;
}

// ---------------------------------------------------------------------------
// 角色契约注入 agent system prompt（marker 追加/替换，对齐 belief-state 模式）
// ---------------------------------------------------------------------------

export const ROLE_CONTRACT_MARKER = '\n\n# YOUR ROLE CONTRACT';

export function renderRoleContractBlock(contract: CharacterContract): string {
  const protagonistSection = isProtagonist(contract)
    ? [
        `\n主角声明：${contract.protagonist_statement}`,
        `核心欲望：${contract.core_desire}`,
        `主动决策算法：${contract.decision_algorithm}`,
        `不可触碰底线：${contract.untouchable_line}`,
        `读者代入锚点：${contract.reader_anchor}`,
      ].join('\n')
    : '';
  return (
    ROLE_CONTRACT_MARKER +
    '\n\n' +
    `你是 ${contract.name}（${contract.identity}，${contract.faction}）。` +
    `\n身份标签：${contract.tags.identity_tag}` +
    `\n表现标签：${contract.tags.performance_tag}` +
    `\n内核标签：${contract.tags.core_tag}` +
    `\n反差行为证据：${contract.tags.evidence}` +
    `\n外部目标：${contract.outer_goal}` +
    `\n内在需求：${contract.inner_need}` +
    `\n创伤：${contract.wound}` +
    `\n恐惧：${contract.fear}` +
    `\n缺陷：${contract.flaw}` +
    `\n错误信念：${contract.misbelief}` +
    `\n底线：${contract.moral_line}` +
    `\n秘密：${contract.secret}` +
    `\n能力：${contract.ability}（代价：${contract.ability_cost}）` +
    `\n语言特征：${contract.speech_pattern}` +
    `\n行为习惯：${contract.behavior_habit}` +
    `\n可识别细节：${contract.recognizable_detail}` +
    (contract.conflicts ? `\n利益冲突：${contract.conflicts}` : '') +
    `\n角色弧线：${contract.arc_start} → ${contract.arc_midpoint} → ${contract.arc_climax} → ${contract.arc_end}` +
    protagonistSection +
    '\n\n你的行动由目标、性格、处境、已知信息和关系压力共同决定。'
  );
}

export function injectRoleContract(systemMessage: string, contract: CharacterContract): string {
  const block = renderRoleContractBlock(contract);
  const markerPos = systemMessage.indexOf(ROLE_CONTRACT_MARKER);
  if (markerPos === -1) {
    return systemMessage + block;
  }
  return systemMessage.slice(0, markerPos) + block;
}
