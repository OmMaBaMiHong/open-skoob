import OpenCC from "opencc-js";

/**
 * 实体别名归并 —— 拆书「净化」缺的那一环。
 *
 * 去重本来就是对的：纪事师和设定师都按 `{graph_id, name}` MERGE，同一个名字
 * 反复抽出只会累积出场次数，不会重复建节点。**但键是精确 name。**
 *
 * 于是「朱慈」「朱慈烺」「太子」「殿下」变成四个 Entity：
 *
 *   - 各带一份残缺档案（设定师看到的是四个只出现在部分章节的小角色）
 *   - 出场次数被摊薄（真主角 87 章，摊成 40/25/15/7）
 *   - plot_weight 因此都不够高，问「主角是谁」排不到前面
 *   - 知识库问答拿到的是碎片，答「他的发展过程」只能答出四分之一
 *
 * 这个模块定的是**归并规则**，不碰数据库——规则错了后果是把两个不同角色
 * 合成一个，那是不可逆的数据损坏，必须能脱库反复验。
 *
 * ## 合并谁
 *
 * 判定别名这件事本身要模型来做（「太子」和「朱慈烺」是不是同一个人，
 * 只有读过书才知道）。这里负责的是模型给出候选之后的**安全闸**：
 *
 *   1. 类型必须一致——角色不能和地点合并，模型偶尔会犯这种错；
 *   2. 不接受成环/链式合并（A→B 且 B→C），一律解析到最终代表；
 *   3. 代表选**出场最多**的那个，不是名字最长的——出场多的那个名字
 *      才是正文里的主要称呼，档案和检索都该挂在它下面。
 *
 * ## 合并什么
 *
 * 出场边取并集、出场次数求和、首次登场取最小、档案字段**逐字段取非空**
 * （别名节点上可能有本体没有的信息，直接覆盖会丢）。
 */

/** 一个待归并的实体（从图谱回读来的）。 */
export interface AliasCandidate {
  readonly name: string;
  readonly type: string;
  readonly appearanceCount: number;
  readonly firstChapter: number | null;
  readonly plotWeight: number;
}

const simplifiedName = OpenCC.Converter({ from: "t", to: "cn" });

/** Recall only: spelling variants still require the existing model's chapter evidence. */
export function recallAliasGroups(
  candidates: ReadonlyArray<AliasCandidate>,
  chaptersByName: ReadonlyMap<string, ReadonlySet<number>>,
  options: { spellingOnly?: boolean } = {},
): string[][] {
  const variants = new Map<string, string[]>();
  const byName = new Map(candidates.map(candidate => [candidate.name, candidate]));
  const parent = new Map(candidates.map(candidate => [candidate.name, candidate.name]));
  const find = (name: string): string => {
    let root = name;
    while (parent.get(root) !== root) root = parent.get(root)!;
    while (parent.get(name) !== root) { const next = parent.get(name)!; parent.set(name, root); name = next; }
    return root;
  };
  const chapters = new Map<number, string[]>();
  for (const candidate of candidates) {
    const key = JSON.stringify([candidate.type, simplifiedName(candidate.name.normalize("NFKC").trim())]);
    variants.set(key, [...(variants.get(key) ?? []), candidate.name]);
    for (const chapter of chaptersByName.get(candidate.name) ?? []) {
      chapters.set(chapter, [...(chapters.get(chapter) ?? []), candidate.name]);
    }
  }
  if (options.spellingOnly) return [...variants.values()].filter(names => names.length > 1);
  // Compare only names sharing a chapter; no appearance/ranking cutoff.
  const shared = new Map<string, Map<string, number>>();
  for (const names of chapters.values()) {
    for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
      const a = names[i]!, b = names[j]!;
      if (byName.get(a)!.type !== byName.get(b)!.type) continue;
      const counts = shared.get(a) ?? new Map<string, number>();
      counts.set(b, (counts.get(b) ?? 0) + 1); shared.set(a, counts);
    }
  }
  for (const [a, counts] of shared) for (const [b, count] of counts) {
    const unionSize = (chaptersByName.get(a)?.size ?? 0) + (chaptersByName.get(b)?.size ?? 0) - count;
    if ((count >= 2 && count / unionSize >= 0.3) || a.includes(b) || b.includes(a)) {
      parent.set(find(a), find(b));
    }
  }
  const clusters = new Map<string, string[]>();
  for (const candidate of candidates) {
    const root = find(candidate.name);
    clusters.set(root, [...(clusters.get(root) ?? []), candidate.name]);
  }
  // Keep orthographic groups intact even when co-occurrence clusters span batches.
  const groups = [...variants.values()].filter(names => names.length > 1);
  for (const names of clusters.values()) {
    names.sort((a, b) => (chaptersByName.get(b)?.size ?? 0) - (chaptersByName.get(a)?.size ?? 0));
    for (let i = 0; i < names.length; i += 12) {
      const batch = names.slice(i, i + 12);
      if (batch.length > 1) groups.push(batch);
    }
  }
  return [...new Map(groups.map(names => [JSON.stringify([...names].sort()), names])).values()];
}

/** 模型给出的一组「这些是同一个人」。 */
export interface AliasGroupProposal {
  /** 组里所有名字，含本体和别名。 */
  readonly names: ReadonlyArray<string>;
  /** 模型建议的代表名（可选，最终仍由出场次数决定）。 */
  readonly preferred?: string;
  readonly reason?: string;
}

/** 归并计划：把 aliases 并进 canonical。 */
export interface AliasMergePlan {
  readonly canonical: string;
  readonly aliases: ReadonlyArray<string>;
  readonly mergedAppearanceCount: number;
  readonly mergedFirstChapter: number | null;
  readonly reason: string;
}

/** 被拒绝的提议，要记进日志——静默丢弃等于骗自己。 */
export interface AliasRejection {
  readonly names: ReadonlyArray<string>;
  readonly why: string;
}

export interface AliasPlanResult {
  readonly plans: ReadonlyArray<AliasMergePlan>;
  readonly rejected: ReadonlyArray<AliasRejection>;
}

/**
 * 把模型提议转成可执行的归并计划，顺带挡掉不安全的提议。
 *
 * @param candidates 图谱里真实存在的实体。不在这里面的名字一律忽略——
 *                   模型可能提到书里根本没有的名字。
 */
export function planAliasMerges(
  candidates: ReadonlyArray<AliasCandidate>,
  proposals: ReadonlyArray<AliasGroupProposal>,
): AliasPlanResult {
  const byName = new Map(candidates.map((c) => [c.name, c]));
  const plans: AliasMergePlan[] = [];
  const rejected: AliasRejection[] = [];
  /** 已被并掉或已当过代表的名字，防止链式/重复合并。 */
  const claimed = new Set<string>();

  for (const proposal of proposals) {
    const unique = [...new Set(proposal.names.map((n) => n.trim()).filter(Boolean))];

    // 图谱里不存在的名字直接剔除——模型经常顺嘴提到没抽出来的称呼。
    const present = unique.filter((name) => byName.has(name));
    if (present.length < 2) {
      rejected.push({
        names: unique,
        why: present.length === 0
          ? "组里没有一个名字在图谱里"
          : "去掉图谱里不存在的名字后不足两个，无可归并",
      });
      continue;
    }

    // 已经参与过归并的不能再动——链式合并（A→B 且 B→C）会让代表指向一个
    // 已经不存在的节点，写库时静默失败。
    const conflicting = present.filter((name) => claimed.has(name));
    if (conflicting.length > 0) {
      rejected.push({ names: present, why: `已参与过其他归并：${conflicting.join("、")}` });
      continue;
    }

    // 类型必须一致。角色并进地点这种错模型会犯，而且并了不可逆。
    const types = new Set(present.map((name) => byName.get(name)!.type));
    if (types.size > 1) {
      rejected.push({ names: present, why: `类型不一致（${[...types].join("、")}），不合并` });
      continue;
    }

    const members = present.map((name) => byName.get(name)!);
    const canonical = pickCanonical(members, proposal.preferred);
    const aliases = present.filter((name) => name !== canonical);

    const firstChapters = members
      .map((m) => m.firstChapter)
      .filter((n): n is number => typeof n === "number");

    for (const name of present) claimed.add(name);

    plans.push({
      canonical,
      aliases,
      mergedAppearanceCount: members.reduce((sum, m) => sum + m.appearanceCount, 0),
      mergedFirstChapter: firstChapters.length > 0 ? Math.min(...firstChapters) : null,
      reason: proposal.reason?.trim() || `别名归并：${aliases.join("、")} → ${canonical}`,
    });
  }

  return { plans, rejected };
}

/**
 * 选代表。
 *
 * **按出场次数**，不按名字长短、也不无条件听模型的。正文里出现最多的那个称呼
 * 才是读者认的名字，档案和检索都该挂在它下面。模型的 preferred 只在
 * 出场次数打平时用来破局。
 */
export function pickCanonical(
  members: ReadonlyArray<AliasCandidate>,
  preferred?: string,
): string {
  const sorted = [...members].sort((a, b) =>
    b.appearanceCount - a.appearanceCount
    || b.plotWeight - a.plotWeight
    // 全平时用模型的建议破局，再不行按名字长度（全名通常更长）
    || (a.name === preferred ? -1 : b.name === preferred ? 1 : 0)
    || b.name.length - a.name.length
    || a.name.localeCompare(b.name));
  return sorted[0]!.name;
}

/**
 * 档案字段合并：逐字段取非空。
 *
 * 别名节点上可能有本体没有的信息（设定师分别为两个「不同角色」写过档案），
 * 整体覆盖会丢东西，所以按字段挑。本体优先——它出场多，档案更可信。
 */
export function mergeProfileFields(
  canonical: Readonly<Record<string, unknown>>,
  aliases: ReadonlyArray<Readonly<Record<string, unknown>>>,
  fields: ReadonlyArray<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of fields) {
    const own = canonical[field];
    if (typeof own === "string" && own.trim()) continue;   // 本体有值，不动
    for (const alias of aliases) {
      const value = alias[field];
      if (typeof value === "string" && value.trim()) {
        out[field] = value;
        break;
      }
    }
  }
  return out;
}
