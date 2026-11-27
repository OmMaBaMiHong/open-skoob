/**
 * 拆书提示词的 Skill MD 装配层 —— 共享加载器（step-skill-loader）的一份配置。
 *
 * 机制（三层覆盖/结构校验/热加载/占位符注入）都在共享底座里，这里只剩
 * 文件表和前缀。写书 agent 的提示词走同一个底座（agents/prompt-skills.ts）——
 * 差异只在配置，不在机制。
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DECONSTRUCTION_DISPLAY_LABELS_PROMPT } from "./display-labels.js";
import {
  createStepSkillLoader,
  type StepSkillDiagnostic, type StepSkillLoadOptions, type StepSkillRenderOptions,
} from "../skills/step-skill-loader.js";

export type DeconstructionStep =
  | "opening" | "opening-chapter" | "opening-merge"
  | "chapter-card" | "emotion" | "cycle" | "volume"
  | "worldview" | "realm-ladder" | "alias" | "relations" | "reverse-outline" | "foreshadow"
  | "golden-three" | "vocabulary-cleanup" | "weight-review";

export type DeconstructionSkillDiagnostic = StepSkillDiagnostic & { readonly step: DeconstructionStep };

const LOADER = createStepSkillLoader<DeconstructionStep>({
  builtinRoot: join(dirname(fileURLToPath(import.meta.url)), "skills"),
  overridePrefix: "deconstruction",
  label: "拆书",
  files: {
    "opening": "拆书-开卷定调-Skill.md",
    "opening-chapter": "拆书-开卷单章-Skill.md",
    "opening-merge": "拆书-开卷汇总-Skill.md",
    "chapter-card": "拆书-章节卡-Skill.md",
    "emotion": "拆书-情绪曲线-Skill.md",
    "cycle": "拆书-循环收口-Skill.md",
    "volume": "拆书-卷纲收口-Skill.md",
    "worldview": "拆书-世界观总纲-Skill.md",
    "realm-ladder": "拆书-境界天梯-Skill.md",
    "alias": "拆书-别名归并-Skill.md",
    "relations": "拆书-实体关系-Skill.md",
    "reverse-outline": "拆书-逆向大纲-Skill.md",
    "foreshadow": "拆书-伏笔梳理-Skill.md",
    "golden-three": "拆书-黄金三章-Skill.md",
    "vocabulary-cleanup": "拆书-设定清洗-Skill.md",
    "weight-review": "拆书-权重修正-Skill.md",
  },
});

export const DECONSTRUCTION_STEPS = LOADER.steps;

export function loadDeconstructionSkill(
  step: DeconstructionStep,
  options?: StepSkillLoadOptions,
): string {
  return LOADER.load(step, options);
}

export function renderDeconstructionPrompt(
  step: DeconstructionStep,
  options?: StepSkillRenderOptions,
): string {
  const prompt = LOADER.render(step, options);
  return ["emotion", "alias", "golden-three", "vocabulary-cleanup", "weight-review"].includes(step) ? prompt : prompt + DECONSTRUCTION_DISPLAY_LABELS_PROMPT;
}
