/**
 * 循环 → 大卷 → 全书 的三级归并。
 *
 * 拆书的收口和写书的「卷与循环」是同一套结构，只是方向相反：
 *
 *   写书   意图 → 世界观 → 大纲 → 卷纲 → 章纲 → 正文        （自上而下写）
 *   拆书   正文 → 章纲 → 循环(小卷纲) → 大卷纲 → 全书大纲    （自下而上收）
 *
 * 三级都要**边拆边收**，不是等全书读完再一次性总结：
 *
 *   - 第 10 章判定一个循环闭合 → 立刻把这 10 章收成一份小卷纲
 *   - 三五个循环走完判定一张大地图翻篇 → 立刻收成一份大卷纲
 *   - 全书结束 → 收成全书大纲
 *
 * 为什么必须增量：一次性把 1440 章的章纲丢给模型做总结，一是超窗口，
 * 二是它会丢掉中段——实测过「1440 章 353 步全绿、产出却是空的」，
 * 长上下文里的遗漏是静默的。分层收口每一层的输入都在窗口内，而且每一层
 * 都能单独校验。
 */
import type { CycleSpan } from "./cycle-strategy.js";

/** 一个已经收口的循环（小卷纲）。 */
export interface CycleSummary {
  readonly id: string;
  readonly title: string;
  /** 这个循环讲了什么。 */
  readonly summary: string;
  /** 这个循环要达成什么——对应写书 OutlineVolumeEntry.goal。 */
  readonly goal: string;
  readonly chapterStart: number;
  readonly chapterEnd: number;
  /** 为什么在这里切——来自确定性信号，可直接显示给用户。 */
  readonly boundaryReason: string;
  /** 这个循环的主场景，用于判定大地图是否翻篇。 */
  readonly place?: string;
  /** 本循环的最高爽点级别。 */
  readonly climax?: string;
}

/** 一张大地图（大卷纲）。形状对齐写书的 OutlineVolumeEntry。 */
export interface VolumeSummary {
  readonly id: string;
  readonly title: string;
  /** 如「1-80章」，与写书侧同格式。 */
  readonly chapterRange: string;
  readonly goal: string;
  /** 地图锚定：这一卷发生在哪、有哪些势力、受什么约束。 */
  readonly volume: {
    readonly name: string;
    readonly region?: string;
    readonly factions?: string;
    readonly constraints?: string;
  };
  /** 这一卷由哪些循环组成。 */
  readonly cycleIds: ReadonlyArray<string>;
  readonly boundaryReason: string;
}

/* ══════════════════════════ 大地图判定 ══════════════════════════ */

export interface VolumeGroupingInput {
  readonly cycles: ReadonlyArray<CycleSummary>;
  /** 一卷至少几个循环。太少不成卷——那只是一个循环。 */
  readonly minCycles?: number;
  /** 一卷最多几个循环，超了强切。 */
  readonly maxCycles?: number;
}

export const DEFAULT_MIN_CYCLES_PER_VOLUME = 2;
export const DEFAULT_MAX_CYCLES_PER_VOLUME = 6;

/** 一次分组的结果：区间 + 为什么这么切。 */
export interface VolumeSpan {
  readonly cycleIds: ReadonlyArray<string>;
  readonly chapterStart: number;
  readonly chapterEnd: number;
  readonly boundaryReason: string;
}

/**
 * 把循环归成大地图。
 *
 * 判据有三条，都来自已经收口的循环，不额外调模型：
 *
 *   1. **大爽点** —— 调研里最硬的一条：大爽点是每卷一个的量级
 *      （Boss 战逆转、身份曝光、伏笔集中回收）。出现大爽点，这一卷多半到头了。
 *   2. **主场景切换** —— 大地图翻篇通常伴随地域更换：出了这座城、进了那个秘境。
 *   3. **循环数上限** —— 前两条都没出现时的兜底。
 *
 * 和循环判定一样，**强切要留痕**：说明这一段没有明显的卷边界特征，
 * 让用户能判断是书本身如此，还是我们没抓到。
 */
export function groupIntoVolumes(input: VolumeGroupingInput): ReadonlyArray<VolumeSpan> {
  const { cycles } = input;
  if (cycles.length === 0) return [];
  const min = input.minCycles ?? DEFAULT_MIN_CYCLES_PER_VOLUME;
  const max = input.maxCycles ?? DEFAULT_MAX_CYCLES_PER_VOLUME;

  const spans: VolumeSpan[] = [];
  let bucket: CycleSummary[] = [];

  const flush = (reason: string): void => {
    if (bucket.length === 0) return;
    spans.push({
      cycleIds: bucket.map((c) => c.id),
      chapterStart: bucket[0]!.chapterStart,
      chapterEnd: bucket[bucket.length - 1]!.chapterEnd,
      boundaryReason: reason,
    });
    bucket = [];
  };

  for (const [i, cycle] of cycles.entries()) {
    bucket.push(cycle);
    const isLast = i === cycles.length - 1;
    if (isLast) { flush("全书结束"); break; }

    if (bucket.length < min) continue;

    const next = cycles[i + 1]!;
    const reasons: string[] = [];
    if (cycle.climax === "large") reasons.push("大爽点收束");
    if (cycle.place && next.place && cycle.place !== next.place) {
      reasons.push(`主场景切换（${cycle.place} → ${next.place}）`);
    }

    if (reasons.length > 0) {
      flush(reasons.join(" + "));
    } else if (bucket.length >= max) {
      flush(`按循环数上限（${max} 个）强制切分——这一段没有明显的卷边界特征`);
    }
  }

  // 尾巴太短就并进上一卷，不单独成卷。
  if (spans.length > 1) {
    const last = spans[spans.length - 1]!;
    if (last.cycleIds.length < min) {
      const prev = spans[spans.length - 2]!;
      spans.splice(spans.length - 2, 2, {
        cycleIds: [...prev.cycleIds, ...last.cycleIds],
        chapterStart: prev.chapterStart,
        chapterEnd: last.chapterEnd,
        boundaryReason: prev.boundaryReason,
      });
    }
  }
  return spans;
}

/** 章节范围的标准写法，与写书侧 OutlineVolumeEntry.chapterRange 同格式。 */
export function formatChapterRange(start: number, end: number): string {
  return start === end ? `${start}章` : `${start}-${end}章`;
}

/**
 * 循环收口时，哪些角色该刷新档案。
 *
 * 档案是**可叠加进化**的：第 3 章的朱慈和第 90 章的朱慈不是一个人。所以不能
 * 在全书拆完后生成一次静态快照，而要在每个循环收口时，拿这个循环里新增的
 * 剧情去演进已有的档案。
 *
 * 但也不能每个循环把所有角色都刷一遍——那是几十倍的开销。只刷**本循环真正
 * 出过场**的：没出场就没有新信息，进化调用会空转（agent-sync 的 evolveCard
 * 在 newInfo 为空时直接返回 null）。
 */
export function entitiesToEvolve(input: {
  /** 本循环每章的出场实体。 */
  readonly appearances: ReadonlyArray<{ readonly chapter: number; readonly names: ReadonlyArray<string> }>;
  /** 出场几次才值得刷——只露一面的路人不必每轮进化。 */
  readonly minAppearances?: number;
}): ReadonlyArray<{ readonly name: string; readonly chapters: ReadonlyArray<number> }> {
  const min = input.minAppearances ?? 1;
  const byName = new Map<string, number[]>();
  for (const row of input.appearances) {
    for (const name of row.names) {
      const list = byName.get(name) ?? [];
      list.push(row.chapter);
      byName.set(name, list);
    }
  }
  return [...byName.entries()]
    .filter(([, chapters]) => chapters.length >= min)
    .map(([name, chapters]) => ({ name, chapters }))
    // 出场多的先刷：预算不够时先保证主要角色。
    .sort((a, b) => b.chapters.length - a.chapters.length);
}
