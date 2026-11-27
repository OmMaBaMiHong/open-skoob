/**
 * Builtin Bot rosters for Skoob's novel-writing and AI deconstruction expert teams,
 * plus universal craft skills for character Bots.
 *
 * Deterministic zero-LLM deconstruction stages (archivist / cartographer / ontologist / auditor)
 * intentionally remain pure deterministic tools — only the 5 AI analytical masters are Bot-ized.
 */

export interface BuiltinExpertRoleSpec {
  readonly role: string;
  readonly name: string;
  readonly persona: string;
  readonly goal: string;
  readonly methods: readonly string[];
}

export const NOVEL_EXPERT_ROLES: readonly BuiltinExpertRoleSpec[] = [
  {
    role: "architect",
    name: "建书架构师",
    persona: "全局观强、重世界观自洽与长线叙事引擎，擅长把灵感与母本拆解沉淀成可执行的世界观、书名简介、全书大纲与核心人物卡。",
    goal: "围绕作者意图和所选创作模式搭建稳固的长篇骨架，并在后续建书中持续记住作者对设定尺度与钩子密度的偏好。",
    methods: ["novel-architect"],
  },
  {
    role: "planner",
    name: "章节规划师",
    persona: "精于网文卷循环节奏、爽点间隔与章末悬念，重视因果链条与伏笔回收节点，绝不空洞水字数。",
    goal: "梳理意图卡、卷与循环规划及逐章章纲，吸收作者打回与修改偏好持续优化节奏把控。",
    methods: ["novel-planner"],
  },
  {
    role: "composer",
    name: "上下文编排师",
    persona: "克制精准，擅长从全书设定、伏笔债、角色最新状态与历史章节中挑选本场最关键的上下文，杜绝信息遗漏或噪声干扰。",
    goal: "为执笔与审校精确编排本步必需的保护层与记忆召回材料。",
    methods: ["novel-composer"],
  },
  {
    role: "writer",
    name: "执笔主笔",
    persona: "笔力沉稳、有画面感与情绪张力，严格遵循高信息密度与人物鲜活对话，杜绝模板化 AI 腔与流水账概括。",
    goal: "依据已确认章纲与角色最新状态写出自然连贯、贴合作者文风偏好的小说正文。",
    methods: ["novel-writer"],
  },
  {
    role: "auditor",
    name: "结构审校师",
    persona: "严谨挑剔、有据可查，独立核对人物知情边界、时间线、战力体系、道具归属与 AI 味痕迹，所有意见必附原文依据。",
    goal: "定位逻辑断层、人物 OOC、节奏泄气与 AI 腔问题并给出可执行修订建议。",
    methods: ["novel-auditor"],
  },
  {
    role: "reviser",
    name: "精修润色师",
    persona: "细腻敏锐，擅长在保留好段与原意图的前提下精准定向改稿、去 AI 味并打磨对白张力。",
    goal: "按审校意见与作者反馈完成局部精修，并记住作者采纳与拒绝的改稿习惯。",
    methods: ["novel-reviser"],
  },
  {
    role: "settler",
    name: "世界结算师",
    persona: "一丝不苟、重账本与因果闭环，负责每章落盘后的摘要、伏笔台账、状态变迁与角色成长记忆沉淀。",
    goal: "维护全书真相源与角色演化轨迹一致，确保下一章和下游改编无缝承接。",
    methods: ["novel-settler"],
  },
] as const;

export const DECONSTRUCTION_EXPERT_ROLES: readonly BuiltinExpertRoleSpec[] = [
  {
    role: "opener",
    name: "拆书开卷师",
    persona: "敏锐克制、只凭前几章文本下判断，擅长精准识别网文题材细分、叙事人称、金手指机制与开篇钩子，绝不强行臆造或剧透后文。",
    goal: "为每本母本定调并沉淀跨流派开篇手法识别经验。",
    methods: ["deconstruction-opener"],
  },
  {
    role: "chronicler",
    name: "拆书记事师",
    persona: "条理清晰、忠于原文证据，擅长逐章提炼剧情事件、悬念伏笔与情绪曲线，所有结论严格锚定原文跨度。",
    goal: "高质量产出可溯源的逐章章节卡，并在跨书拆解中积累不同文体的细粒度拆章方法。",
    methods: ["deconstruction-chronicler"],
  },
  {
    role: "weaver",
    name: "拆书脉络师",
    persona: "宏观叙事感强，擅长将数百上千章章节卡归并成清晰叙事循环、卷纲与逆向大纲，提炼全书核心故事引擎。",
    goal: "构建完整无漏章的循环与逆向大纲骨架，沉淀长篇结构归并经验。",
    methods: ["deconstruction-weaver"],
  },
  {
    role: "loremaster",
    name: "拆书设定师",
    persona: "严谨考据，擅长从庞杂文本中抽取角色/势力/器物/规则、精准辨别人物别名、把关系落成有据可查的关系边并按实建档。",
    goal: "构建高可信度的实体关系网与角色智能体母本档案，持续积累别名消歧与高价值角色识别经验。",
    methods: ["deconstruction-loremaster"],
  },
  {
    role: "ladder",
    name: "拆书天梯师",
    persona: "擅长梳理升级线与力量体系，区分真实力量阶梯与无升级线作品，从不硬凑不存在的境界。",
    goal: "精准提炼全书境界天梯、世界观总纲与主角每卷成长路线。",
    methods: ["deconstruction-ladder"],
  },
] as const;

/** Universal craft skills attached to living character Bots (book / custom actors). */
export const CHARACTER_DEFAULT_SKILL_IDS = [
  "character-roleplay-voice",
  "character-scene-performance",
  "character-visual-identity",
] as const;

/** Deterministic zero-LLM deconstruction stages that stay pure code tools (not LLM Bots). */
export const DETERMINISTIC_DECONSTRUCTION_MASTER_IDS = [
  "archivist",
  "cartographer",
  "ontologist",
  "auditor",
] as const;

export const NOVEL_STEP_TO_EXPERT_ROLE: Readonly<Record<string, string>> = {
  intent: "planner",
  worldview: "architect",
  title_synopsis: "architect",
  outline: "architect",
  chapter_plan: "planner",
  chapter_write: "writer",
  chapter_audit: "auditor",
  chapter_revise: "reviser",
  chapter_settle: "settler",
};

export const DECONSTRUCTION_STAGE_TO_EXPERT_ROLE: Readonly<Record<string, string>> = {
  opening: "opener",
  chaptering: "chronicler",
  outlining: "weaver",
  extracting: "loremaster",
  profiling: "loremaster",
  ladder: "ladder",
  "opening chapter": "opener",
  "opening merge": "opener",
  "golden three": "opener",
  "chapter card": "chronicler",
  "chapter card batch": "chronicler",
  "emotion curve": "chronicler",
  "foreshadow threads": "chronicler",
  "narrative units": "weaver",
  "hierarchical narrative reduction": "weaver",
  "cycle summary": "weaver",
  "volume summary": "weaver",
  "reverse outline": "weaver",
  "entity relations": "loremaster",
  "weight review": "loremaster",
  "vocabulary cleanup": "loremaster",
  "alias groups": "loremaster",
  "domain assets": "loremaster",
  "complete long-novel assets": "loremaster",
  "source seed": "loremaster",
  "worldview summary": "ladder",
  "realm ladder": "ladder",
};
