/**
 * 写书 agent 提示词的 Skill MD 装配层 —— 共享加载器的又一份配置。
 *
 * 审计遗留 P3：agents/*.ts 里 12+ 个 agent 的提示词是代码字符串，
 * 七步编排之外的都没进 Skill 体系。从这里开始渐进迁移——机制走
 * step-skill-loader（三层覆盖/结构校验/热加载/占位符），与拆书完全同套。
 *
 * 首批：润色（polisher，静态双语）、结构审稿（continuity reviewer，
 * 双语带占位符 GENRE_NAME / PROTAGONIST_BLOCK / SEARCH_NOTE / DIM_LIST）。
 * 用户想改「润色的雷点清单」或「审稿的评分校准」，改 MD 即可，
 * 放进 `.skoob/skills/writing-<step>/SKILL.md` 还能按项目覆盖。
 *
 * 迁移余量（按价值排序，照此模式一次一个）：
 * reviser（三个变体）→ composer → architect → chapter-analyzer → 其余。
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { currentChapterStageMaterials } from "./chapter-stage-materials.js";
import {
  createStepSkillLoader,
  type StepSkillLoadOptions, type StepSkillRenderOptions,
} from "../skills/step-skill-loader.js";

export type WritingAgentStep =
  | "polisher-zh" | "polisher-en"
  | "reviewer-zh" | "reviewer-en"
  /** 智能体卡契约：字段、tier、type、权重、完整性口径的唯一真源。 */
  | "agent-card-zh" | "agent-card-en"
  /** 建书意图卡上的候选书名。 */
  | "intent-title"
  /** 作者提修改意见后改写意图卡。 */
  | "intent-revise";

const LOADER = createStepSkillLoader<WritingAgentStep>({
  builtinRoot: join(dirname(fileURLToPath(import.meta.url)), "skills"),
  overridePrefix: "writing",
  label: "写书编辑",
  files: {
    "polisher-zh": "写书-润色-zh-Skill.md",
    "polisher-en": "写书-润色-en-Skill.md",
    "reviewer-zh": "写书-结构审稿-zh-Skill.md",
    "reviewer-en": "写书-结构审稿-en-Skill.md",
    "agent-card-zh": "智能体卡-zh-Skill.md",
    "agent-card-en": "智能体卡-en-Skill.md",
    "intent-title": "写书-意图卡书名-Skill.md",
    "intent-revise": "写书-意图卡改写-Skill.md",
  },
});

export const WRITING_AGENT_STEPS = LOADER.steps;

export function loadWritingAgentSkill(step: WritingAgentStep, options?: StepSkillLoadOptions): string {
  const reviewer = currentChapterStageMaterials()?.reviewer;
  if (reviewer?.step === step && !options?.override) return reviewer.body;
  return LOADER.load(step, options);
}

export function renderWritingAgentPrompt(step: WritingAgentStep, options?: StepSkillRenderOptions): string {
  const reviewer = currentChapterStageMaterials()?.reviewer;
  if (reviewer?.step === step && !options?.override) return LOADER.renderBody(step, reviewer.body, options);
  return LOADER.render(step, options);
}

/**
 * 智能体卡契约——注入给所有产卡的提示词。
 *
 * 为什么必须只有一份：这套契约曾经在六处各写一份（世界观 roles、角色档案、
 * 派生子智能体、正文新登场智能体、AgentSync 单卡与子智能体），其中三处说
 * 「缺字段一律不生成」，另外三处说「可留空、残缺也保留」——同一个
 * generateCharacters 提示词里相邻两条就自相矛盾。而落库的 AgentCardSchema
 * 只要求 name，残缺卡本来就照收。净效果是提示词让模型把本可入库的卡憋回去，
 * 丢的正是智能体档案本身。口径归一到 MD 后，改一处即全链路生效。
 */
export function renderAgentCardContract(language: "zh" | "en", options?: StepSkillRenderOptions): string {
  return LOADER.render(language === "en" ? "agent-card-en" : "agent-card-zh", options);
}
