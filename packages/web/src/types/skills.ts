import { skillCatalogGroup } from "../../../engine-contracts/src/catalog-classification";
export { skillCatalogGroup } from "../../../engine-contracts/src/catalog-classification";
import type { SkillInfo } from "../lib/api";

/** strategist 标记方法的顾问用途；画像、方法及个人身份在统一智能体目录中关联。 */
export const isWritingAdvisor = (skill: Pick<SkillInfo, "id" | "catalogGroup" | "sourceGraphId">) => skillCatalogGroup(skill) === "strategist";
export const isSourceTeam = (skill: Pick<SkillInfo, "id" | "catalogGroup" | "sourceGraphId">) => skillCatalogGroup(skill) === "source-team";

/** 用途分组来自资产元数据；旧 ID 规则只在共享分类函数中兼容。 */
export const SKILL_GROUPS: ReadonlyArray<{
  id: string; label: string; hint: string; match: (s: SkillInfo) => boolean;
}> = [
  { id: "source-team", label: "专家团来源", hint: "小说母本的专家团资料", match: isSourceTeam },
  {
    id: "style", label: "写作风格", hint: "拆书提炼与文本蒸馏的文风画像，可挂进任意作品",
    match: (s) => s.subtype === "style",
  },
  {
    id: "creation", label: "创作流程", hint: "现有创作步骤的执行规范",
    match: (s) => skillCatalogGroup(s) === "creation",
  },
  {
    id: "writing-craft", label: "写作规范", hint: "黄金一章/黄金三章等硬性写作纪律",
    match: (s) => skillCatalogGroup(s) === "writing-craft",
  },
  {
    id: "quality", label: "质量门禁", hint: "章节审查 / 去 AI 味：写完必过的关卡",
    match: (s) => skillCatalogGroup(s) === "quality",
  },
  {
    id: "strategist", label: "智能体", hint: "能真回答你的创作顾问，帮你设计感情线、对白与情节",
    match: (s) => skillCatalogGroup(s) === "strategist",
  },
  {
    id: "genre", label: "天王流派", hint: "决定题材调性与套路库",
    match: (s) => skillCatalogGroup(s) === "genre",
  },
  {
    id: "external", label: "外部技能", hint: "外部来源的旧技能；新增时按实际用途分组",
    match: (s) => skillCatalogGroup(s) === "external",
  },
  {
    id: "builtin", label: "平台技能", hint: "尚未标注具体用途的平台技能",
    match: (s) => skillCatalogGroup(s) === "builtin",
  },
  {
    id: "other", label: "其他", hint: "未归类",
    match: (s) => skillCatalogGroup(s) === "other",
  },
];

/** 用途优先于来源，同一能力只展示在首个匹配分组（subtype 匹配最优先，如风格资产）。 */
export const skillGroupOf = (skill: SkillInfo) => SKILL_GROUPS.find(group => group.match(skill))
  ?? SKILL_GROUPS.find(group => group.id === skillCatalogGroup(skill))
  ?? SKILL_GROUPS[SKILL_GROUPS.length - 1]!;
