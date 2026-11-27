/**
 * 母本里按名字找东西 —— 容错优先。
 *
 * 用户常用语音输入，名字经常是同音错字（「吕杨」→「吕阳」）或只说半个名字。
 * 母本是二创的参考项，找不到不是故障：能近似匹配就直接给真实数据并说明怎么匹配的，
 * 匹配不上就给最接近的几个候选，由模型自己挑或顺口问用户。
 */
import { pinyin } from "pinyin-pro";

export interface NameCandidate {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly aliases: ReadonlyArray<string>;
  /** 剧情权重：同分时重要的排前面。 */
  readonly weight: number;
}

export interface NameMatch {
  readonly candidate: NameCandidate;
  readonly score: number;
  readonly by: "原名" | "别名" | "拼音相近" | "字形相近" | "名字包含" | "语义相近";
}

/** 近似匹配到这个分数就直接采用；低于它只作候选推荐。 */
export const ACCEPT_SCORE = 0.8;
const SUGGEST_SCORE = 0.34;

const toPinyin = (text: string): string =>
  pinyin(text, { toneType: "none", type: "array", nonZh: "consecutive" }).join("").replace(/\s+/gu, "").toLowerCase();

function editSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const x = [...a], y = [...b];
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return 1 - prev[y.length]! / Math.max(x.length, y.length);
}

/** 一个说法对一个名字的最佳分数与方式。 */
function scoreName(query: string, name: string): { score: number; by: NameMatch["by"] } {
  const q = query.trim(), n = name.trim();
  if (!q || !n) return { score: 0, by: "字形相近" };
  if (q === n) return { score: 1, by: "原名" };
  const scores: Array<{ score: number; by: NameMatch["by"] }> = [
    { score: editSimilarity(q, n), by: "字形相近" },
    { score: editSimilarity(toPinyin(q), toPinyin(n)) * 0.95, by: "拼音相近" },
  ];
  // 只说了半个名字（「清尘」→「清尘仙子」）：按覆盖比例给分。
  if (q.length >= 2 && n.includes(q)) scores.push({ score: 0.6 + 0.4 * (q.length / n.length), by: "名字包含" });
  if (n.length >= 2 && q.includes(n)) scores.push({ score: 0.6 + 0.4 * (n.length / q.length), by: "名字包含" });
  return scores.reduce((best, s) => (s.score > best.score ? s : best));
}

/** 在候选里找最像的，返回按分数排好的列表（含原名/别名精确命中）。 */
export function rankNames(query: string, candidates: ReadonlyArray<NameCandidate>): NameMatch[] {
  const ranked: NameMatch[] = [];
  for (const candidate of candidates) {
    let best = { ...scoreName(query, candidate.name) };
    for (const alias of candidate.aliases) {
      const s = scoreName(query, alias);
      const aliasScore = { score: s.score, by: s.by === "原名" ? "别名" as const : s.by };
      if (aliasScore.score > best.score) best = aliasScore;
    }
    if (best.score >= SUGGEST_SCORE) ranked.push({ candidate, score: best.score, by: best.by });
  }
  return ranked.sort((a, b) => b.score - a.score || b.candidate.weight - a.candidate.weight);
}
