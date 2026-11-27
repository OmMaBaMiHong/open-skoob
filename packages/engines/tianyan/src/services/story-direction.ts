/**
 * 剧情方向模板库（P0-9）。
 *
 * 新建长篇无参考模板（天王 fanfic 分支是二创用）——剧情发展方向由用户选：
 * 建书时随机取 1-2 个方向给用户选，选定后持久化到书配置，
 * 推演/大纲/正文都按该方向（buildSimulationGuidance 的 direction 已支持）。
 */
export interface StoryDirection {
  readonly id: string;
  readonly description: string;
  /** 该方向在大纲/推演中的体现提示。 */
  readonly outlineHint: string;
  /** 叙事模式建议:单主角 / 群像文(智能体配置按此分配主角权重)。 */
  readonly suggestedMode?: "single" | "ensemble";
  /** 推演指导:注入《仿真世界指导》的方向约束文本。 */
  readonly guidance: string;
}

export const STORY_DIRECTIONS: ReadonlyArray<StoryDirection> = [
  { id: "热血升级流", description: "打怪升级、逆袭打脸、战力膨胀", outlineHint: "主线以升级阶梯推进,每阶段有明确战力/境界提升与打脸爽点", suggestedMode: "single", guidance: "主角为唯一核心(权重 90-100)。仿真中主角高频行动、持续变强、打脸旧势力;配角围绕主角服务,戏份权重梯度下降。" },
  { id: "悬疑解密", description: "谜案、真相、层层反转、抽丝剥茧", outlineHint: "主线以谜题/真相为锚,每卷揭开一层,伏笔密集,结局大反转", suggestedMode: "single", guidance: "主角以调查/解谜驱动(权重 90-100)。仿真中信息逐步揭示,红鲱鱼与真相并存;关键线索由高权重角色掌握,防止提前泄底。" },
  { id: "群像权谋", description: "多角色博弈、朝堂/商战/派系斗争", outlineHint: "主线以多方势力博弈为主,主角在棋局中周旋,关系网复杂", suggestedMode: "ensemble", guidance: "群像文:声明多个核心主角(3-5 人,首主角 90-100,其余 80-100)。仿真按核心名单分配戏份权重,各核心独立立场与博弈;交汇节点(多方碰面/事件)重点推演,非核心角色不抢戏。" },
  { id: "轻松日常", description: "日常温馨、种田经营、治愈", outlineHint: "主线以生活/经营/人际为主,冲突温和,节奏舒缓", suggestedMode: "single", guidance: "主角为核心(权重 90-100)。仿真以日常互动/经营为主,少对抗多合作;事件烈度调低,冲突温和收尾。" },
  { id: "暗黑致郁", description: "黑暗压抑、疯批、命运残酷", outlineHint: "主线沉重,主角常陷绝境,人性黑暗面,结局不一定圆满", suggestedMode: "single", guidance: "主角为核心(权重 90-100)。仿真中负面事件/压制高频,主角常陷绝境;对手方(反派/势力)权重上调以维持压迫感。" },
  { id: "快节奏爽文", description: "扮猪吃虎、打脸、连续爽点", outlineHint: "主线节奏快,高频打脸/收获,配角工具化服务于爽感", suggestedMode: "single", guidance: "主角为唯一核心(权重 90-100)。仿真中主角快速行动、连续收获/打脸;配角工具化(权重压低),服务主角爽点节奏。" },
  { id: "情感虐恋", description: "爱恨纠葛、误会、破镜重圆", outlineHint: "主线以情感冲突驱动,分合反复,虐点与糖点交替", suggestedMode: "single", guidance: "主角为核心(权重 90-100)。仿真以情感冲突驱动:误会→分离→复合循环;情感对手方(爱慕者/前任)权重上调。" },
  { id: "探险夺宝", description: "秘境探险、夺宝、解密", outlineHint: "主线以探索/寻宝/闯关为主,每卷一个新地图,宝藏与危机并存", suggestedMode: "single", guidance: "主角为核心(权重 90-100)。仿真以探索/寻宝/闯关为主,每卷新地图事件;队伍型配角(盟友)权重中等,共同推进。" },
];

/** 随机取 n 个方向（给用户选；n 超过总数返回全量）。 */
export function pickRandomDirections(n: number): ReadonlyArray<StoryDirection> {
  const pool = [...STORY_DIRECTIONS];
  const count = Math.min(Math.max(0, n), pool.length);
  const picked: StoryDirection[] = [];
  for (let i = 0; i < count; i++) {
    const index = Math.floor(Math.random() * pool.length);
    picked.push(pool[index]);
    pool.splice(index, 1);
  }
  return picked;
}

export function getDirectionById(id: string): StoryDirection | undefined {
  return STORY_DIRECTIONS.find((d) => d.id === id);
}
