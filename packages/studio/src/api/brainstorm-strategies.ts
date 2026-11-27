/**
 * 脑洞卡生成策略 —— 统一资产体系（asset type='strategy', subtype='brainstorm'）。
 *
 * 策略的结构化字段（选题偏好/脑洞方向/文风/画风/插画提示词模板）存在
 * asset_content 的 strategy.json 里；模板入库、后台可 CRUD（迁移 051 起并入 asset，
 * 2026-09-09 用户裁决：不许两套体系）。
 *
 * 路由：每轮消费轮转取 N 个启用策略，一个策略出一张卡，卡与配图都跟策略走。
 * 资产缓存读不到（空库/DB 挂）回落内置种子（BRAINSTORM_FALLBACK）。
 */
import { getCachedAssets, getCachedContent } from "@skoob/core/db";

export interface BrainstormStrategy {
  readonly id: string;
  readonly label: string;
  /** 选题偏好：什么 flavor 的热点适合这条策略。 */
  readonly focus: string;
  /** 脑洞方向：把热点往哪个方向改写。 */
  readonly hook: string;
  /** 简介文风。 */
  readonly synopsisStyle: string;
  readonly applicability?: string;
  readonly counterexamples?: string;
  readonly synopsisRecipe?: string;
  readonly rubricNotes?: string;
  /** 画风描述（展示用）。 */
  readonly coverStyleId?: string;
  readonly artStyle: string;
  /** 插画提示词模板，占位符 {title} {genre} {synopsis}。 */
  readonly imagePrompt: string;
}

/** 内置种子：与迁移 051 迁入 asset 的数据同文；仅当资产缓存读不到时兜底。 */
export const BRAINSTORM_FALLBACK: ReadonlyArray<BrainstormStrategy> = [
  {
    id: "urban-suspense", label: "都市悬疑",
    focus: "社会新闻里的罪案、失踪、身份谜团、监控与证据的反常细节",
    hook: "往隐藏真相与连环反转方向改写：一个日常秩序背后藏着系统性阴谋，主角越查越深，发现身边每个人都在说谎",
    synopsisStyle: "冷峻克制、悬念层层递进，短句造紧张感，结尾留一个颠覆认知的钩子",
    artStyle: "冷色调电影感都市夜景，霓虹与雨夜反光，构图留白有压迫感，悬疑海报质感",
    imagePrompt: "短剧关键帧插画封面。故事《{title}》（{genre}）：{synopsis}。截取简介中最具悬念张力的一个瞬间作画：主角身处都市夜色中的关键现场。构图：电影中景，浅景深，前景剪影与背景环境层层递进，画面一侧留出叙事呼吸空间。光线：电影级低调布光，冷蓝主光配霓虹点缀，雨夜地面反光，体积光穿雾。质感：2.5D 精致插画风，细节丰富，电影调色，8k 高清。严禁出现任何文字、水印、标识；人物面部结构准确不变形；不血腥。",
  },
  {
    id: "period-spy", label: "年代谍战",
    focus: "历史档案、旧物、年代感事件、涉外与机构类新闻",
    hook: "往身份潜伏与信仰冲突方向改写：主角在多重身份间行走，最亲近的人可能是对手，任务与人性的拉扯不断升级",
    synopsisStyle: "年代质感浓、克制隐忍，用细节（旧物、暗号、纪律）造氛围，结尾留身份悬念",
    artStyle: "做旧胶片质感，老建筑、旧报纸与昏黄灯光，暖褐与青灰色调，年代剧海报构图",
    imagePrompt: "短剧关键帧插画封面。故事《{title}》（{genre}）：{synopsis}。截取简介中最具张力的一幕：年代感场景中的对峙或潜伏瞬间。构图：电影中景或过肩镜头，前景用旧报纸、密电、怀表等道具做叙事引导。光线：昏黄台灯与窗外冷月光对撞，空气中浮尘的体积光，胶片颗粒氛围。质感：做旧胶片调色（暖褐青灰），2.5D 精致插画风，服装与陈设严格符合年代，8k 高清。严禁出现任何文字、水印、标识；人物面部结构准确不变形。",
  },
  {
    id: "fantasy-east", label: "东方奇幻",
    focus: "奇异现象、民俗传说、未解之谜、考古与文物类新闻",
    hook: "往超自然规则与觉醒体系方向改写：现实表层之下有一套隐秘的非凡规则，主角意外入局并逐步觉醒",
    synopsisStyle: "想象力飞扬、设定感强，规则讲清楚但不剧透底牌，结尾留一个宏大的入口",
    artStyle: "东方奇幻水墨融合光效，山水云雾与符箓纹样，宏大而神秘的场景构图",
    imagePrompt: "短剧关键帧插画封面。故事《{title}》（{genre}）：{synopsis}。截取简介中最具奇幻冲击的一幕：主角初见非凡规则显形的瞬间。构图：大场景与小人物的比例反差，山水云雾层层推远，视觉焦点集中在一处奇光。光线：神光乍破云层，符箓微光环绕，冷暖对撞。质感：水墨晕染融合精致光效，东方奇幻美学，细节丰富，8k 高清。严禁出现任何文字、水印、标识；人物面部结构准确不变形。",
  },
  {
    id: "scifi-frontier", label: "科技末世",
    focus: "AI、航天、生物科技、能源与互联网行业的大新闻",
    hook: "往技术失控与文明拐点方向改写：一项新技术揭开世界真相，主角站在人类秩序崩塌或跃迁的临界点上",
    synopsisStyle: "硬核设定与紧迫感并存，用专业细节建立可信度，结尾留文明级的抉择悬念",
    artStyle: "赛博冷蓝与金属质感，巨型结构与机械细节，末世或深空氛围的电影级构图",
    imagePrompt: "短剧关键帧插画封面。故事《{title}》（{genre}）：{synopsis}。截取简介中技术奇点降临的关键瞬间：巨型科技造物或异常现象前的渺小人物。构图：史诗比例反差，工业设计感的结构细节，景深分明。光线：冷蓝主光配屏幕辉光，警报红点缀，雾气体积光。质感：硬表面精致渲染，赛博美学，电影调色，8k 高清。严禁出现任何文字、水印、标识；人物面部结构准确不变形。",
  },
  {
    id: "urban-emotion", label: "都市情感",
    focus: "民生、婚恋、职场、代际与消费类的民生热点",
    hook: "往情感反转与人生重启方向改写：一场变故撕开体面生活的裂缝，主角在失去中重新选择自己要的人生",
    synopsisStyle: "细腻共情、烟火气足，用生活细节戳人，结尾留温暖又揪心的悬念",
    artStyle: "暖色生活流，城市街巷与家居光影，日系清新插画质感，情绪氛围浓",
    imagePrompt: "短剧关键帧插画封面。故事《{title}》（{genre}）：{synopsis}。截取简介中最戳心的日常瞬间：主角在生活化场景中的情绪特写或背影。构图：日系生活流中景，窗光与街道纵深，画面温暖克制。光线：傍晚暖阳或深夜暖灯，柔光弥漫，轻微逆光轮廓。质感：日系清新插画风，色彩柔和过渡细腻，8k 高清。严禁出现任何文字、水印、标识；人物面部结构准确不变形。",
  },
  {
    id: "history-ark", label: "历史架空",
    focus: "国际局势、地缘博弈、考古发现、典籍与传统文化新闻",
    hook: "往架空王朝与庙堂权谋方向改写：把现实的博弈投影到一个架空的朝代，主角以小身份卷入改写国运的棋局",
    synopsisStyle: "史诗感与权谋张力并重，语言厚重，结尾留天下棋局的悬念",
    artStyle: "古风工笔融合戏剧光效，宫阙、烽烟与朝堂气象，历史正剧海报质感",
    imagePrompt: "短剧关键帧插画封面。故事《{title}》（{genre}）：{synopsis}。截取简介中庙堂博弈或战局转折的一幕：主角立于权谋棋局的关键位置。构图：宫阙纵深或沙场大场景，人物如棋子错落，视线聚焦主角。光线：烛火与天光对撞，烽烟逆光，庄严的戏剧性布光。质感：古风工笔融合电影光效，服饰器物考究，8k 高清。严禁出现任何文字、水印、标识；人物面部结构准确不变形。",
  },
];

interface StrategyJson {
  readonly focus?: string;
  readonly hook?: string;
  readonly synopsisStyle?: string;
  readonly applicability?: string;
  readonly counterexamples?: string;
  readonly synopsisRecipe?: string;
  readonly rubricNotes?: string;
  readonly coverStyleId?: string;
  readonly artStyle?: string;
  readonly imagePrompt?: string;
}

/** 从统一资产缓存读启用策略（type='strategy', subtype='brainstorm'，public+approved）。 */
export async function loadStrategies(): Promise<ReadonlyArray<BrainstormStrategy>> {
  const assets = await getCachedAssets({ type: "strategy", subtype: "brainstorm" }).catch(() => []);
  const out: BrainstormStrategy[] = [];
  for (const asset of assets) {
    if(asset.visibility!=="public" || asset.reviewStatus!=="approved") continue;
    const raw = await getCachedContent(asset.id, "strategy.json").catch(() => null);
    if (!raw) continue;
    try {
      const fields = JSON.parse(raw) as StrategyJson;
      out.push({
        id: asset.id,
        label: asset.title,
        focus: fields.focus ?? "",
        hook: fields.hook ?? "",
        synopsisStyle: fields.synopsisStyle ?? "",
        applicability: fields.applicability,
        counterexamples: fields.counterexamples,
        synopsisRecipe: fields.synopsisRecipe,
        rubricNotes: fields.rubricNotes,
        coverStyleId: fields.coverStyleId,
        artStyle: fields.artStyle ?? "",
        imagePrompt: fields.imagePrompt ?? "",
      });
    } catch {
      // strategy.json 损坏：跳过这条，不影响其他策略
    }
  }
  return assets.length > 0 ? out : [...BRAINSTORM_FALLBACK];
}

/**
 * 轮转取 N 个启用策略。offset = 当日已生成卡数（调用方传入）——
 * 起点完全由 offset 决定：第 1 批取前 3 个方向、第 2 批取后 3 个……
 * 与进程无关，重启/多实例都不会重复出同几个策略。
 */
export async function nextStrategies(count: number, offset = 0): Promise<ReadonlyArray<BrainstormStrategy>> {
  const all = await loadStrategies();
  const total = all.length;
  if (total === 0) return [];
  const n = Math.max(1, Math.min(count, total));
  const start = (Math.max(0, offset) / n) * n % total; // 按批对齐：每批内不重复
  return Array.from({ length: n }, (_, i) => all[(start + i) % total]!);
}

export async function strategyById(id: string): Promise<BrainstormStrategy | undefined> {
  const all = await loadStrategies();
  return all.find((strategy) => strategy.id === id) ?? BRAINSTORM_FALLBACK.find((s) => s.id === id);
}
