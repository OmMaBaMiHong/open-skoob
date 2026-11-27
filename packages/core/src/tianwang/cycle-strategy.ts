/**
 * 循环边界判定 —— 可插拔策略。
 *
 * 为什么要有策略这一层：**不同书的循环逻辑不一样**。系统流每 3 章一个小循环、
 * 打脸收尾；历史正剧可能三十章才走完一个势力博弈；无限流按副本切，副本进出
 * 就是硬边界。用一套固定权重去套所有书，切出来的循环必然有一半是错的。
 *
 * 所以这里只定契约：**给每一条「章与章之间的缝」打分，分高的就是候选边界**。
 * 具体怎么打分由策略决定，默认给一个通用的加权策略，后面可以按流派挂不同的。
 *
 * 关键设计：**判定不交给模型自由发挥。**
 *
 * 原先是把 1440 张章卡一次性丢给模型说「归并成叙事单元」。模型不擅长在长序列里
 * 数数与定位，切出来的边界既不可解释也不可校验——你没法问它「为什么第 8 章切」，
 * 也没法写门禁去查。
 *
 * 改成两段：
 *   1. 这里用确定性信号算出候选边界（可解释：主角团更换 + 情绪断崖 + 中爽点收尾）
 *   2. 模型只在候选点附近做确认与命名——它擅长的是概括，不是数数
 *
 * 信号的选择有依据。中文网文方法论给的是「一个循环长什么样」：
 * 铺垫—高潮—过渡的螺旋，起承转爽，大爽点每卷一个；
 * 叙事可视化研究给的是「用什么信号切」：角色共现变化、情绪断崖、时间跳跃、
 * 重大反转。两边正好互补，下面的信号是两者的交集。
 */

/** 一章在判定时用得到的特征。全部来自章卡，不额外调模型。 */
export interface ChapterSignal {
  readonly number: number;
  /** 本章出场的实体名（角色/势力/地点都算）。 */
  readonly cast: ReadonlyArray<string>;
  /** 情绪强度 0–10。缺省 0——没打分时该信号自然失效，不会乱切。 */
  readonly intensity: number;
  /** 爽点级别。 */
  readonly climax: string;
  /** 本章主要地点，用于探测场景迁移。 */
  readonly place?: string;
  /** 叙事时间是否发生跳跃（闪回、跨月跨年）。 */
  readonly timeJump?: boolean;
  /** 本章回收了伏笔——集中回收是卷边界的强信号。 */
  readonly foreshadowPaid?: number;
}

/** 一条缝的评分。`after` 表示「在第 after 章之后切」。 */
export interface BoundaryScore {
  readonly after: number;
  readonly score: number;
  /** 得分构成，逐项列出——这是「可解释」的载体，要能直接说给用户听。 */
  readonly reasons: ReadonlyArray<{ readonly signal: string; readonly weight: number; readonly note: string }>;
}

export interface CycleStrategyInput {
  readonly chapters: ReadonlyArray<ChapterSignal>;
  /** 循环长度的软约束。切出来太碎或太长都不像循环。 */
  readonly minLength?: number;
  readonly maxLength?: number;
}

export interface CycleBoundaryStrategy {
  readonly id: string;
  readonly label: string;
  /** 一句话说明这套策略适合什么书。 */
  readonly suitedFor: string;
  score(input: CycleStrategyInput): ReadonlyArray<BoundaryScore>;
}

/* ══════════════════════════ 通用策略 ══════════════════════════ */

/** 绝对下界：短于 3 章的区间不成其为循环，无论书多长。 */
export const DEFAULT_MIN_CYCLE = 3;
/** 绝对上界：超过这个长度的区间无论如何都该再切一刀。 */
export const DEFAULT_MAX_CYCLE = 60;

/**
 * 按书长推出这本书的循环预算 —— 不是写死的 3/15。
 *
 * 写死常量的代价实测过：`min=3 / max=15` 是按几十章的短篇定的，套到
 * 1605 章的书上，加权分里 `castTurnover > 0.5` 几乎每章都成立
 * （网文本来就一章换一批配角），于是绝大多数刀都切在 min 上——
 * 1605 章切出 **420 个「循环」**、平均 3.8 章一个。
 *
 * 后果是双重的，成本那一层还只是次要的：
 *   成本  420 次循环收口 + 253 次分层归并，占整本书账单的 57%
 *   质量  3 章的区间根本没有起承转合，而收口提示词要模型逐项填
 *         startState / midpointReversal / climax / settlement 十一个字段——
 *         逼着它对着三章流水账编出一个「完整故事」，产出必然是空话。
 *
 * 所以循环长度要跟着书长走。经验锚点是网文自身的结构：一个循环是一段
 * 「铺垫—高潮—收束」，通常十几到三十章；一本书的循环数不该随章数线性膨胀，
 * 否则「循环」就退化成了「章节分组」。这里取次线性：章数 /25 得目标循环数，
 * 封顶 60（再多就不是结构，是目录），再由目标平均长度反推上下界。
 */
export function resolveCycleBudget(chapterCount: number): {
  readonly targetCycles: number;
  readonly minLength: number;
  readonly maxLength: number;
} {
  if (chapterCount <= 0) {
    return { targetCycles: 0, minLength: DEFAULT_MIN_CYCLE, maxLength: DEFAULT_MAX_CYCLE };
  }
  const targetCycles = Math.max(1, Math.min(
    Math.max(3, Math.ceil(chapterCount / 25)),
    60,
    Math.floor(chapterCount / DEFAULT_MIN_CYCLE) || 1,
  ));
  const average = chapterCount / targetCycles;
  const minLength = Math.max(DEFAULT_MIN_CYCLE, Math.round(average * 0.5));
  const maxLength = Math.min(
    DEFAULT_MAX_CYCLE,
    Math.max(minLength + 2, Math.round(average * 1.6)),
  );
  return { targetCycles, minLength, maxLength };
}

/**
 * 通用加权策略。
 *
 * 权重目前是**等量级的经验值，不是调参结果**——真调参要拿多本书的人工标注做基准，
 * 现在没有。所以先让每个信号都能说话，跑几本书看候选边界合不合理再动。
 * 权重写成常量导出，就是为了方便之后按流派覆盖。
 */
export const GENERIC_WEIGHTS = {
  /** 出场阵容大换血——最强的结构信号：换人往往就是换故事。 */
  castTurnover: 3.0,
  /** 情绪断崖：高峰之后陡降，典型的「高潮—过渡」交界。 */
  emotionCliff: 2.5,
  /** 中爽点收尾——起承转爽的「爽」落在循环末尾。 */
  mediumClimax: 2.0,
  /** 大爽点：卷级信号，权重给满。 */
  largeClimax: 4.0,
  /** 场景迁移。 */
  placeShift: 1.5,
  /** 时间跳跃。 */
  timeJump: 2.0,
  /** 伏笔集中回收——大爽点的伴随信号。 */
  foreshadowPayoff: 1.5,
} as const;

/** 阵容更替率：两章出场实体的对称差 / 并集。 */
function castTurnover(a: ReadonlyArray<string>, b: ReadonlyArray<string>): number {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size === 0 && sb.size === 0) return 0;
  let shared = 0;
  for (const x of sa) if (sb.has(x)) shared += 1;
  const union = sa.size + sb.size - shared;
  return union === 0 ? 0 : 1 - shared / union;
}

export function createGenericCycleStrategy(
  weights: Readonly<Record<keyof typeof GENERIC_WEIGHTS, number>> = GENERIC_WEIGHTS,
): CycleBoundaryStrategy {
  return {
    id: "generic",
    label: "通用",
    suitedFor: "没有明显流派特征时的兜底；各信号等量级加权",
    score({ chapters }) {
      const out: BoundaryScore[] = [];
      for (let i = 0; i < chapters.length - 1; i += 1) {
        const cur = chapters[i]!;
        const next = chapters[i + 1]!;
        const reasons: Array<{ signal: string; weight: number; note: string }> = [];
        let score = 0;

        const turnover = castTurnover(cur.cast, next.cast);
        if (turnover > 0.5) {
          const w = weights.castTurnover * turnover;
          score += w;
          reasons.push({
            signal: "阵容更替", weight: w,
            note: `出场角色更替 ${Math.round(turnover * 100)}%`,
          });
        }

        // 情绪断崖：本章是个高点，下一章明显回落。
        const drop = cur.intensity - next.intensity;
        if (cur.intensity >= 6 && drop >= 3) {
          const w = weights.emotionCliff * (drop / 10);
          score += w;
          reasons.push({
            signal: "情绪断崖", weight: w,
            note: `第 ${cur.number} 章 ${cur.intensity} 分，下一章跌到 ${next.intensity} 分`,
          });
        }

        if (cur.climax === "medium") {
          score += weights.mediumClimax;
          reasons.push({ signal: "中爽点收尾", weight: weights.mediumClimax, note: "本章以中爽点收束" });
        }
        if (cur.climax === "large") {
          score += weights.largeClimax;
          reasons.push({ signal: "大爽点收尾", weight: weights.largeClimax, note: "本章是卷级爽点" });
        }

        if (cur.place && next.place && cur.place !== next.place) {
          score += weights.placeShift;
          reasons.push({
            signal: "场景迁移", weight: weights.placeShift,
            note: `${cur.place} → ${next.place}`,
          });
        }

        if (next.timeJump) {
          score += weights.timeJump;
          reasons.push({ signal: "时间跳跃", weight: weights.timeJump, note: "下一章发生叙事时间跳跃" });
        }

        if ((cur.foreshadowPaid ?? 0) >= 2) {
          const w = weights.foreshadowPayoff * Math.min(cur.foreshadowPaid ?? 0, 4) / 2;
          score += w;
          reasons.push({
            signal: "伏笔回收", weight: w,
            note: `本章集中回收 ${cur.foreshadowPaid} 条伏笔`,
          });
        }

        out.push({ after: cur.number, score, reasons });
      }
      return out;
    },
  };
}

/* ══════════════════════════ 切分 ══════════════════════════ */

export interface CycleSpan {
  readonly start: number;
  readonly end: number;
  /** 这一刀为什么切在这——直接可以显示给用户。 */
  readonly boundaryReason: string;
}

/**
 * 按评分切出循环区间。
 *
 * 不是简单取 top-N：得同时满足长度约束，否则会切出一堆 1 章的"循环"。
 * 做法是贪心扫描——在满足最小长度的前提下取局部最高分；超过最大长度还没找到
 * 好的切点，就在最大长度处强切并注明「按长度上限强制切分」。
 *
 * 强切要留痕：那说明这本书这一段没有明显的循环特征，用户看到这句话能判断
 * 是书本身平铺直叙，还是我们的信号没抓到。闷头切一刀不说话是最糟的。
 */
export function segmentCycles(
  scores: ReadonlyArray<BoundaryScore>,
  input: CycleStrategyInput,
): ReadonlyArray<CycleSpan> {
  const chapters = input.chapters;
  if (chapters.length === 0) return [];
  const budget = resolveCycleBudget(chapters.length);
  const min = input.minLength ?? budget.minLength;
  const max = input.maxLength ?? budget.maxLength;
  const byAfter = new Map(scores.map((s) => [s.after, s]));

  /*
   * 显著性阈值取自**这本书自己的分数分布**，不是一个固定的 `>= 2`。
   *
   * 固定阈值的问题是它假定了各信号的绝对量级对所有书通用。实际不通用：
   * 网文一章换一批配角，`castTurnover` 长期在 0.6~0.8，乘 3.0 的权重就有
   * 1.8~2.4，于是「超过 2 分」这个门槛几乎每条缝都过得去——阈值形同虚设，
   * 切点实际由 min 长度决定。反过来，一本人物关系稳定的书可能整本都到不了
   * 2 分，于是全靠 max 强切，一刀都说不出理由。
   *
   * 改成按目标循环数取分位：全书候选缝按分数降序，第 targetCycles 名的分数
   * 就是这本书的「显著」门槛。这样切点永远来自**相对突出**的缝，
   * 而循环数落在预算附近；书本身有没有明显结构，也仍然如实反映在
   * boundaryReason 上（够不到门槛的段落照样走 max 强切并留痕）。
   */
  const ranked = scores.map((s) => s.score).filter((s) => s > 0).sort((a, b) => b - a);
  const threshold = ranked.length === 0
    ? Number.POSITIVE_INFINITY
    : ranked[Math.min(budget.targetCycles, ranked.length) - 1]!;

  const spans: CycleSpan[] = [];
  let start = chapters[0]!.number;

  for (let i = 0; i < chapters.length; i += 1) {
    const n = chapters[i]!.number;
    const length = n - start + 1;
    if (length < min) continue;

    const isLast = i === chapters.length - 1;
    if (isLast) {
      spans.push({ start, end: n, boundaryReason: "全书结束" });
      break;
    }

    // 在 [min, max] 窗口里找局部最高分：比左右邻居都高，且够显著。
    const here = byAfter.get(n)?.score ?? 0;
    const prev = byAfter.get(chapters[i - 1]?.number ?? -1)?.score ?? 0;
    const next = byAfter.get(chapters[i + 1]?.number ?? -1)?.score ?? 0;
    const isPeak = here > prev && here >= next && here >= threshold;

    if (isPeak || length >= max) {
      const reasons = byAfter.get(n)?.reasons ?? [];
      spans.push({
        start, end: n,
        boundaryReason: isPeak && reasons.length > 0
          ? reasons.map((r) => r.signal).join(" + ")
          : `按长度上限（${max} 章）强制切分——这一段没有明显的循环特征`,
      });
      start = chapters[i + 1]!.number;
    }
  }

  // 收尾：贪心可能留下不足 min 的尾巴，并进上一个循环而不是单独成段。
  const lastChapter = chapters[chapters.length - 1]!.number;
  const covered = spans.length > 0 ? spans[spans.length - 1]!.end : start - 1;
  if (covered < lastChapter) {
    if (spans.length > 0 && lastChapter - covered < min) {
      const last = spans[spans.length - 1]!;
      spans[spans.length - 1] = { ...last, end: lastChapter };
    } else {
      spans.push({ start: covered + 1, end: lastChapter, boundaryReason: "全书结束" });
    }
  }
  return spans;
}

/* ══════════════════════════ 注册表 ══════════════════════════ */

const STRATEGIES = new Map<string, CycleBoundaryStrategy>();

export function registerCycleStrategy(strategy: CycleBoundaryStrategy): void {
  STRATEGIES.set(strategy.id, strategy);
}

export function getCycleStrategy(id?: string): CycleBoundaryStrategy {
  return (id ? STRATEGIES.get(id) : undefined) ?? STRATEGIES.get("generic")!;
}

export function listCycleStrategies(): ReadonlyArray<CycleBoundaryStrategy> {
  return [...STRATEGIES.values()];
}

registerCycleStrategy(createGenericCycleStrategy());
