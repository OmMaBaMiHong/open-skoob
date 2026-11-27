/**
 * 七步流程中文名/英文名唯一真相源。
 *
 * 历史:七步中文名散落 4 处(creation-step.ts 引擎值对象、前端 STEP_LABELS、
 * server 消息组装、skill 映射)——改一次同步多处必漂移。统一收敛到本模块,
 * 前端/服务端全部从这里 import;skill 文件映射(SKILL_FILE_NAMES)是路径数据,不在此列。
 */

/** 七步 + 意图卡 中文名。 */
export const CREATION_STEP_LABELS_ZH: Readonly<Record<string, string>> = {
  intent: "意图卡",
  worldview: "世界观生成",
  title_synopsis: "书名与简介",
  outline: "全书大纲",
  chapter_plan: "卷与循环",
  chapter_write: "章节正文",
};

/** 七步 + 意图卡 英文名。 */
export const CREATION_STEP_LABELS_EN: Readonly<Record<string, string>> = {
  intent: "Intent",
  worldview: "Worldview",
  title_synopsis: "Title & Synopsis",
  outline: "Outline",
  chapter_plan: "Chapter Planning",
  chapter_write: "Prose",
};

/** 步骤显示名(zh/en;未知类型原样返回 stepId)。 */
export function creationStepLabel(stepId: string, lang: "zh" | "en" = "zh"): string {
  const labels = lang === "zh" ? CREATION_STEP_LABELS_ZH : CREATION_STEP_LABELS_EN;
  // stepId 可能是完整步骤 id(chapter_write-2)——label 按 type 前缀取。
  const base = stepId.split("-")[0] ?? stepId;
  return labels[base] ?? stepId;
}
