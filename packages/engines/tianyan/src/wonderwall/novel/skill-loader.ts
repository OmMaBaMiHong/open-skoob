/**
 * 天衍引擎的步骤 Skill：直接取 @skoob/core 的同一套（含后台提示词库路由）。
 *
 * 这里原来自带一份 skills/ 副本，和 core 逐渐漂移，而且构建时根本没拷进
 * dist——线上走到这里就是 ENOENT。单一真相源在 core，这里只做转发。
 */
import { getCreationStepSkillMarkdown } from "@skoob/core";
import type { LoopStep } from "./creation-step.js";

export async function stepSkillMarkdown(step: LoopStep): Promise<string> {
  return getCreationStepSkillMarkdown(step.value);
}
