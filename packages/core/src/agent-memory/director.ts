/**
 * 书级导演手册（docs/product-positioning.md 第五节「导演手册」）：这本书推演出来的经验。
 *
 * - 死路：仿真里各角色记下的 FAIL（试过、没有水花的剧情线），跨场累计；
 * - 待验证素材：仿真里各角色推进的行动线（CLAIM），等正文来验证；
 * - 采纳（糖）：后续正文里写进去了 → 这类方向作者要；
 * - 未采纳（罚）：连续若干章都没用上 → 这类方向少推。
 *
 * 判定是零 LLM 的字面覆盖（中文双字），每写完一章跑一次。权威在书文件
 * `story/agents/director-handbook.json`（同时是记忆来源，写作召回能检索到），
 * 下一场仿真开局时渲染进世界指导：多往被采纳的方向推，绕开死路。
 */
import { putBookFile, readBookFile } from "../db/book-store.js";
import { textSimilarity, type SimulationRunDigest } from "./digest.js";

export const DIRECTOR_HANDBOOK_PATH = "story/agents/director-handbook.json";

export interface HandbookEntry {
  readonly text: string;
  readonly agent: string;
  /** 被印证的次数：死路 = 被多少场判死；采纳/未采纳 = 次数。 */
  readonly count: number;
  readonly lastRunId: string;
}

export interface PendingMaterial {
  readonly text: string;
  readonly agent: string;
  readonly runId: string;
  /** 已经拿多少章正文对照过还没被采纳。 */
  readonly checks: number;
}

export interface DirectorHandbook {
  readonly version: 1;
  readonly updatedAt: string;
  readonly deadEnds: readonly HandbookEntry[];
  readonly adopted: readonly HandbookEntry[];
  readonly ignored: readonly HandbookEntry[];
  readonly pending: readonly PendingMaterial[];
  /** 已判定过的章节（同一章重写只判一次，避免重复计数）。 */
  readonly scoredChapters: readonly number[];
}

export const DIRECTOR_LIMITS = {
  deadEnds: 20, adopted: 15, ignored: 15, pending: 40, scoredChapters: 200,
  /** 素材的双字有多少比例出现在正文里算「写进去了」。 */
  adoptionCoverage: 0.45,
  /** 对照多少章还没用上就判未采纳。 */
  ignoreAfterChecks: 5,
  /** 两条死路字面相似到这个程度视为同一条。 */
  sameLine: 0.5,
} as const;

export function emptyHandbook(): DirectorHandbook {
  return { version: 1, updatedAt: "", deadEnds: [], adopted: [], ignored: [], pending: [], scoredChapters: [] };
}

export function parseHandbook(raw: string | null): DirectorHandbook {
  if (!raw) return emptyHandbook();
  try {
    const parsed = JSON.parse(raw) as Partial<DirectorHandbook>;
    return parsed.version === 1 ? { ...emptyHandbook(), ...parsed } as DirectorHandbook : emptyHandbook();
  } catch {
    return emptyHandbook();
  }
}

function upsertEntry(list: readonly HandbookEntry[], entry: Omit<HandbookEntry, "count">, limit: number): HandbookEntry[] {
  const index = list.findIndex(item => item.text === entry.text || textSimilarity(item.text, entry.text) >= DIRECTOR_LIMITS.sameLine);
  const next = index >= 0
    ? list.map((item, i) => (i === index ? { ...item, count: item.count + 1, lastRunId: entry.lastRunId } : item))
    : [...list, { ...entry, count: 1 }];
  // 次数多的留下；同次数时新近的留下。
  return next.map((item, order) => ({ item, order }))
    .sort((a, b) => b.item.count - a.item.count || b.order - a.order)
    .slice(0, limit)
    .sort((a, b) => a.order - b.order)
    .map(({ item }) => item);
}

/** 一场仿真结束：FAIL 进死路，CLAIM 进待验证素材。 */
export function absorbRun(handbook: DirectorHandbook, run: SimulationRunDigest, now = new Date()): DirectorHandbook {
  let deadEnds = [...handbook.deadEnds];
  const pending = [...handbook.pending];
  for (const agent of run.agents) {
    for (const fail of agent.fails) deadEnds = upsertEntry(deadEnds, { text: fail, agent: agent.name, lastRunId: run.runId }, DIRECTOR_LIMITS.deadEnds);
    for (const claim of agent.claims) {
      if (pending.some(item => item.text === claim) || handbook.adopted.some(item => item.text === claim)) continue;
      pending.push({ text: claim, agent: agent.name, runId: run.runId, checks: 0 });
    }
  }
  return { ...handbook, updatedAt: now.toISOString(), deadEnds, pending: pending.slice(-DIRECTOR_LIMITS.pending) };
}

/** 素材有多少写进了正文：素材的双字在正文里出现的比例。 */
export function coverage(material: string, text: string): number {
  const flat = (value: string) => value.replace(/[\s\p{P}]/gu, "");
  const source = flat(material);
  const body = flat(text);
  if (source.length < 2 || !body) return 0;
  let total = 0;
  let hit = 0;
  for (let i = 0; i < source.length - 1; i += 1) {
    total += 1;
    if (body.includes(source.slice(i, i + 2))) hit += 1;
  }
  return total ? hit / total : 0;
}

/** 写完一章：待验证素材逐条对照正文，写进去的记采纳，久未使用的记未采纳。同一章只判一次。 */
export function scoreChapter(handbook: DirectorHandbook, chapterNumber: number, chapterText: string, now = new Date()): DirectorHandbook {
  if (handbook.scoredChapters.includes(chapterNumber) || !chapterText.trim()) return handbook;
  let adopted = [...handbook.adopted];
  let ignored = [...handbook.ignored];
  const pending: PendingMaterial[] = [];
  for (const item of handbook.pending) {
    if (coverage(item.text, chapterText) >= DIRECTOR_LIMITS.adoptionCoverage) {
      adopted = upsertEntry(adopted, { text: item.text, agent: item.agent, lastRunId: item.runId }, DIRECTOR_LIMITS.adopted);
    } else if (item.checks + 1 >= DIRECTOR_LIMITS.ignoreAfterChecks) {
      ignored = upsertEntry(ignored, { text: item.text, agent: item.agent, lastRunId: item.runId }, DIRECTOR_LIMITS.ignored);
    } else {
      pending.push({ ...item, checks: item.checks + 1 });
    }
  }
  return {
    ...handbook, updatedAt: now.toISOString(), adopted, ignored, pending,
    scoredChapters: [...handbook.scoredChapters, chapterNumber].slice(-DIRECTOR_LIMITS.scoredChapters),
  };
}

/** 渲染进仿真世界指导（有界）。 */
export function renderDirectorHandbook(handbook: DirectorHandbook, maxChars = 1200): string {
  const sections: string[] = [];
  if (handbook.adopted.length) sections.push(`作者采纳过的方向（多往这类方向推）：\n${handbook.adopted.slice(-6).map(e => `- ${e.agent}：${e.text}`).join("\n")}`);
  if (handbook.deadEnds.length) sections.push(`已证伪的死路（推演里试过没有水花，别再走）：\n${handbook.deadEnds.slice(-6).map(e => `- ${e.text}${e.count > 1 ? `（${e.count} 场）` : ""}`).join("\n")}`);
  if (handbook.ignored.length) sections.push(`推演出来但作者一直没用的方向（少往这推）：\n${handbook.ignored.slice(-4).map(e => `- ${e.agent}：${e.text}`).join("\n")}`);
  if (!sections.length) return "";
  const out = `# 导演手册（这本书历次推演的经验）\n${sections.join("\n")}`;
  return out.length > maxChars ? `${out.slice(0, maxChars - 1)}…` : out;
}

const queues = new Map<string, Promise<unknown>>();

/** 按书串行读改写手册文件（与收口器同一纪律）。 */
export function updateDirectorHandbook(bookId: string, change: (handbook: DirectorHandbook) => DirectorHandbook): Promise<DirectorHandbook> {
  const previous = queues.get(bookId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    const before = parseHandbook(await readBookFile(bookId, DIRECTOR_HANDBOOK_PATH));
    const after = change(before);
    if (after !== before) await putBookFile(bookId, DIRECTOR_HANDBOOK_PATH, JSON.stringify(after, null, 2), { memorySources: true });
    return after;
  });
  queues.set(bookId, next);
  void next.finally(() => { if (queues.get(bookId) === next) queues.delete(bookId); }).catch(() => undefined);
  return next;
}

export async function readDirectorHandbook(bookId: string): Promise<DirectorHandbook> {
  return parseHandbook(await readBookFile(bookId, DIRECTOR_HANDBOOK_PATH).catch(() => null));
}
