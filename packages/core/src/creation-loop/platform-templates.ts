import { createHash } from "node:crypto";
import { resolveStepPrompt, type PromptContext } from "./prompt-library.js";
import { readFileSync } from "node:fs";
import { getPlatformConfig, getCachedAssets, getCachedContent } from "../db/index.js";

export const CREATION_TEMPLATE_FILES = {
  worldview: "世界观设定-Skill.md", title_synopsis: "小说书名与简介-Skill.md",
  outline: "全书大纲-Skill.md", character: "角色设计-Skill.md",
  chapter_plan: "卷与循环-Skill.md", chapter_write: "小说正文-Skill.md",
  chapter_outline: "章节章纲-Skill.md",
} as const;
export const CREATION_TEMPLATE_LABELS = {
  worldview: "世界观", title_synopsis: "书名与简介", outline: "全书大纲", character: "角色档案",
  chapter_plan: "卷与循环", chapter_write: "章节正文",
  // 章纲要素/场景节拍/章摘要口径的虚拟步骤：与六步同一条加载与覆盖链。
  chapter_outline: "章节章纲",
  // 不再单设「黄金三章」（2026-10-01）：每章开头按《小说正文》里同一个金句开场标准写。
  "synopsis-style": "书名简介共用写法",
} as const;
export type CreationTemplateId = keyof typeof CREATION_TEMPLATE_LABELS;
export const CREATION_TEMPLATE_PREFIX = "creation.prompt.";

export const SYNOPSIS_STYLE = `书名简介只采用已确认的网文爆点简介模式，不另加文艺短名、新闻标题、第一人称剧情句或其他文案模板。
书名格式：题材/爆点词：具体身份或职业，开局核心能力、收益或危机。给出一个最终书名，不把多个候选用书名号、竖线或换行拼接。若外层创作步骤要求候选数组，候选分别存入数组，最终书名仍只有一个。
简介按以下同一结构写成连续的小说推荐文案，约350—650字，短段换行：
1. 首行4—6个【】卖点标签，用 + 连接；每个标签分别说明题材、独特机制、身份或情绪卖点，必须在下文兑现。
2. 以具体异常、危机或爆发事件开场，紧接主角被轻视的身份与真正底牌的落差，不写策划说明或新闻复述。
3. 用【能力名：具体效果】展示核心机制，并用（规则、次数限制或代价）说明约束。能力必须改变眼前的事件；谍战等题材可写情报或身份词条，不强加系统、SSS等级或超自然能力。
4. 用一个明确的行动和场面兑现能力与爽点，让敌人或旁人的反应形成反差；最后用反差对白或身份反转留下继续读下去的钩子，不交代完整结局。
统一样例一：诡名：SSS级录名使，开局百万真名
【东方民俗异闻】+【唯一SSS级录名使】+【名字即战力】+【无系统只有花名册】+【升级流】+【爽文】
姓名普查之夜，名字被念到的人会消失；被偷走名字的少年反而掌握百万真名。【职业特性：凡被你说出的名字，皆归你名下】（每天只能说三个名字，说错一个字，失去自己的存在）。敌人以为可以靠人数耗尽他，他却翻开名册：“可是……我名下有你们所有人的名字啊。”
统一样例二：谍战：乙级修械师，开局修出敌营密档
【年代谍战】+【旧物读忆】+【三重潜伏】+【信仰拉扯】+【克制隐忍】
试车台爆炸，一个被轻视的乙级修械师攥住带血齿轮，读到敌方密电；他也是被注销代号的潜伏者。【旧物读忆：触碰旧物，读取持有者最后72小时记忆碎片】（每读一次，抹去自己的72小时）。名单里的第一个代号却指向枕边人，能力兑现与身份反噬同时到来。
学习这两个样例的书名结构、标签、机制词条、叙事节奏和结尾钩子，不复制人名、情节或能力。沿用用户确认的世界观，不能为了格式另造矛盾设定，不虚构榜单成绩。
封面文字、卡片标题、弹窗标题和方案bookTitle必须逐字一致，简介必须兑现同一个书名的身份、能力和开局事件。只输出所需内容，不附模板说明或备选标题。`;

export function defaultCreationTemplate(id: CreationTemplateId): string {
  if (id === "synopsis-style") return SYNOPSIS_STYLE;
  return readFileSync(new URL(`./skills/${CREATION_TEMPLATE_FILES[id]}`, import.meta.url), "utf8");
}

export async function readPlatformTemplateOverride(id: CreationTemplateId): Promise<string | null> {
  const content = await getPlatformConfig(CREATION_TEMPLATE_PREFIX + id).catch(() => null);
  return content?.trim() ? content : null;
}
export async function readCreationTemplate(id: CreationTemplateId, context?: PromptContext): Promise<string> {
  const routed = await resolveStepPrompt("writing", id, context);
  return routed ? [routed.content, routed.supplement].filter(Boolean).join("\n\n") : await readPlatformTemplateOverride(id) || defaultCreationTemplate(id);
}

/** 天魔脑洞与创作共用同一启用模板池；正文或角色名称不参与提示词路由。 */
export async function pickSharedSynopsisTemplate(context?: PromptContext, seed?: string): Promise<string> {
  const routed = await resolveStepPrompt("writing", "synopsis-style", context);
  if (routed) return [routed.content, routed.supplement].filter(Boolean).join("\n\n");
  const pool = await getCachedAssets({ type: "prompt_template", subtype: "brainstorm-synopsis", enabled: true });
  // 给了种子（书 ID）就固定挑同一个模板：同一本书重跑书名简介时提示词不变、可命中缓存；
  // 不同书之间仍然各不相同。没有种子（脑洞批次等）保持随机。
  const ordered = seed ? [...pool].sort((a, b) => String(a.id).localeCompare(String(b.id))) : pool;
  const index = seed ? createHash("sha256").update(seed).digest().readUInt32BE(0) % Math.max(1, ordered.length) : Math.floor(Math.random() * pool.length);
  const chosen = ordered.length ? ordered[index] : undefined;
  const content = chosen ? await getCachedContent(chosen.id, "template.md") : null;
  const fallback = !content ? await getPlatformConfig("brainstorm.synopsis_recipe").catch(() => null) : null;
  return content || fallback || await readCreationTemplate("synopsis-style");
}
