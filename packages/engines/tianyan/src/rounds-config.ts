/**
 * 天衍仿真轮次配置（P0-4 仿真轮次真实化）。
 *
 * 设计依据（tianyan-novel-pipeline-design.md 附录·轮次设计 + 对标 MiroShark）：
 * - 基础仿真 72 轮 = 模拟 72 小时（60min/轮）：对标 MiroShark/MiroFish 默认
 *   72 小时模拟，才能产出详尽舆情数据（角色互动/事件/转折）；用户不满意可再调
 * - 每卷增量 12 轮：该卷角色/剧情针对性推演
 * 前端进度条按 baseSimulationRounds 显示"推演中 X/72"。
 */
export const TIANYAN_ROUNDS = {
  /** 建书基础仿真轮数（= 模拟 72 小时，对标 MiroShark）。 */
  baseSimulationRounds: 72,
  /** 每卷前增量仿真轮数。 */
  volumeSimulationRounds: 12,
  /** 阶梯轮次（按编排步骤）——前期输入薄轻推演,后期设定齐重推演(对标 MiroShark 模板+阶梯)。 */
  staged: {
    intent: 0,        // 意图卡(一句话):不仿真(无智能体——无仿真价值)
    worldview: 24,    // 世界观后:9 要素智能体成型——24 小时舆情(基调/冲突走向)
    titleSynopsis: 0, // 书名简介:从世界观提取(一步动作——不仿真)
    outline: 48,      // 大纲前:48 小时推演(冲突/势力/事件——素材充足供大纲)
    character: 0,     // 角色:LLM 直接生成 + 提取智能体入图谱(不需要仿真)
    chapterPlan: 24,  // 卷前:24 小时(每卷冲突/新角色互动——统一 volumeSimulationRounds)
    chapterWrite: 6,  // 正文每章:6 小时场景预演(场景/钩子)
  },
  /** 聚合世界观 LLM 调用次数。 */
  ontologyCalls: 1,
  /** 建图 NER 调用次数。 */
  nerCalls: 1,
  /** 大纲骨架 LLM 调用次数。 */
  outlineSkeletonCalls: 1,
  /** 每章正文 LLM 调用次数。 */
  chapterCalls: 1,
  /** 锚点 LLM 调用次数。 */
  anchorCalls: 1,
} as const;

/**
 * 七步编排各阶段默认仿真平台(算法配置,可被书级 algorithm_configs.json 的
 * stages 覆盖——天衍页「算法配置」可视化编辑):
 * - twitter:事件发酵/舆论放大器(转发链+短评+评论区——全网热议)
 * - reddit:讨论站队/对话链(评论线程+赞踩反馈——深度讨论)
 * 不仿真的阶段(intent/title_synopsis/character,rounds=0)不在此列。
 */
export const STAGE_PLATFORMS = {
  /** 世界观后:各方对新世界规则的热议(基调/冲突验证)——舆情反应。 */
  worldview: "twitter",
  /** 大纲前:冲突事件发酵扩散、势力表态(大冲突素材)——事件放大器。 */
  outline: "twitter",
  /** 卷纲前:卷内势力博弈/立场站队——讨论战场。 */
  chapterPlan: "reddit",
  /** 卷前增量(planCycle):同卷纲——势力博弈。 */
  volume: "reddit",
  /** 正文预演:本章角色你言我语——对话链。 */
  chapterWrite: "reddit",
  /** 局部推演(simulate 工具):默认舆论场。 */
  simulate: "twitter",
} as const;

/**
 * 七步编排各阶段默认仿真轮次(可被书级 algorithm_configs.json 的 stages.rounds
 * 覆盖——天衍页「算法配置」可视化编辑)。
 *
 * 正式值(与 TIANYAN_ROUNDS.staged 对齐):worldview 24 / outline 48 /
 * chapterPlan 24 / chapterWrite 6。之前默认 1 轮是测试期省 token 的临时值——
 * 实测 1 轮里智能体几乎全在 refresh/围观,只有零星的实质发言,预演素材约等于无,
 * 而前端按设计值(48 轮)展示,两头不一致。质量优先,恢复正式值;某本书要省成本,
 * 用书级算法配置单独调低,不要动全局默认。
 */
const STANDARD_STAGE_ROUNDS = {
  /** 世界观后:24 轮舆情验证基调/冲突。 */
  worldview: 24,
  /** 大纲前:48 轮推演冲突/势力/事件素材。 */
  outline: 48,
  /** 卷纲前:24 轮卷内博弈/新角色互动。 */
  chapterPlan: 24,
  /** 卷前增量(planCycle):12 轮。 */
  volume: 12,
  /** 正文预演:6 轮本章场景对话链。 */
  chapterWrite: 6,
  /** 局部推演(simulate 工具):默认 6 轮。 */
  simulate: 6,
} as const;

/**
 * 轮数档位（审计 P1-J：仿真占总花费约 66%，轮数是一阶因子；原为单一写死档）。
 * - standard：正式值（**默认**，与既有行为完全一致——上面"不要动全局默认"
 *   的既有裁决继续有效）；
 * - lite：各档减半，用于成本敏感的部署/批量任务，显式设 SKOOB_SIM_ROUNDS_PROFILE=lite
 *   才生效。书级 algorithm_configs.json 的 stages.rounds 覆盖仍然最优先。
 */
const ROUND_PROFILES = {
  standard: STANDARD_STAGE_ROUNDS,
  lite: {
    worldview: 12,
    outline: 24,
    chapterPlan: 12,
    volume: 6,
    chapterWrite: 3,
    simulate: 3,
  },
} as const;

export type SimRoundsProfile = keyof typeof ROUND_PROFILES;

export const SIM_ROUNDS_PROFILE: SimRoundsProfile =
  process.env.SKOOB_SIM_ROUNDS_PROFILE === "lite" ? "lite" : "standard";

export const STAGE_ROUNDS: { readonly [K in keyof typeof STANDARD_STAGE_ROUNDS]: number } =
  { ...ROUND_PROFILES[SIM_ROUNDS_PROFILE] };

/** 阶段平台可选项(前端下拉 + 后端校验)。 */
export const STAGE_PLATFORM_OPTIONS = ["twitter", "reddit", "weibo"] as const;

/** 阶梯轮次(按输入丰富度):一句话/薄输入 → 轻推演;完整描述 → 重推演(对标 MiroShark 模板)。 */
export function stagedRoundsFor(instruction: string, complete?: boolean): number {
  if (complete) return TIANYAN_ROUNDS.baseSimulationRounds;
  const len = (instruction ?? "").trim().length;
  if (len < 80) return 2;    // 一句话:轻验证
  if (len < 300) return 8;   // 中等描述
  return TIANYAN_ROUNDS.baseSimulationRounds; // 完整描述:重推演
}
