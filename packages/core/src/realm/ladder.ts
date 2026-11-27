/**
 * 境界天梯（docs/plans/2026-10-01-remix-and-realm-ladder-design.md 第二节）。
 *
 * 一本书里「变强」这件事的完整规则：有哪几级、每一级能做到什么、怎么突破、代价是什么、
 * 主角每一卷爬到哪一级。修仙的境界、都市的异能等级、田园的聚落规模、娱乐圈的咖位都是天梯。
 *
 * 来源三处：流派默认（流派文件的「### 力量体系」）、拆书「天梯师」提炼、写书世界观产出；
 * 使用：世界观、全书目录（突破节点章）、正文（出场角色当前境界）、审校、仿真、二创继承；
 * 更新：每章正文落盘后识别突破，更新角色当前境界（零 LLM）。
 */
import { z } from "zod";

export const REALM_FORMS = ["cultivation", "martial", "ability", "level", "estate", "wealth", "rank", "fame", "civilization", "other"] as const;
export type RealmForm = typeof REALM_FORMS[number];

const text = z.string().trim();

export const RealmTierSchema = z.object({
  name: text.min(1),
  subTiers: z.array(text.min(1)).default([]),
  /** 这一级能做到什么。 */
  canDo: text.default(""),
  /** 战力参照：越阶难度、对谁能赢。 */
  powerMark: text.default(""),
  /** 突破条件：资源、机缘、瓶颈。 */
  breakthrough: text.default(""),
  /** 代价与风险。 */
  cost: text.default(""),
  /** 这一级的剧情舞台与主题。 */
  stage: text.default(""),
}).passthrough();
export type RealmTier = z.infer<typeof RealmTierSchema>;

export const RealmPathSchema = z.object({
  volume: z.coerce.number().int().positive(),
  from: text.default(""),
  to: text.default(""),
  /** 突破节点章号（规划或实际）。 */
  breakthroughChapters: z.array(z.coerce.number().int().positive()).default([]),
  pacing: text.default(""),
}).passthrough();
export type RealmPath = z.infer<typeof RealmPathSchema>;

export const RealmLadderSchema = z.object({
  name: text.min(1),
  form: z.string().trim().transform((value) => (REALM_FORMS as readonly string[]).includes(value) ? value as RealmForm : "other").default("other"),
  role: z.enum(["main", "side"]).catch("main").default("main"),
  /** 越级规则、体系克制、天花板、共通代价。 */
  rules: text.default(""),
  tiers: z.array(RealmTierSchema).min(2),
  /** 主角每卷路线（只有主线天梯有）。 */
  path: z.array(RealmPathSchema).default([]),
}).passthrough();
export type RealmLadder = z.infer<typeof RealmLadderSchema>;

export const BookRealmLaddersSchema = z.object({
  version: z.literal(1).default(1),
  source: z.enum(["genre", "deconstructed", "written", "author", "inherited"]).catch("written").default("written"),
  ladders: z.array(RealmLadderSchema).min(1),
  updatedAt: text.default(""),
}).passthrough();
export type BookRealmLadders = z.infer<typeof BookRealmLaddersSchema>;

/** 角色当前境界（挂在角色卡 profile_extra.realm）。 */
export interface CharacterRealm {
  readonly ladder: string;
  readonly current: string;
  readonly sinceChapter: number;
  readonly history: ReadonlyArray<{ readonly tier: string; readonly chapter: number; readonly evidence: string }>;
}

export const BOOK_REALM_LADDER_PATH = "story/realm-ladder.json";

/** 宽松解析模型产出：接受 {ladders:[…]} / {realmLadder:{…}} / 单个天梯；坏的天梯丢弃，全坏返回 null。 */
export function parseRealmLadders(raw: unknown, source: BookRealmLadders["source"]): BookRealmLadders | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const candidates: unknown[] = Array.isArray(record.ladders) ? record.ladders
    : record.realmLadder ? (Array.isArray(record.realmLadder) ? record.realmLadder : [record.realmLadder])
    : Array.isArray(record.tiers) ? [record] : [];
  const ladders = candidates.flatMap((candidate) => {
    const normalized = normalizeLadder(candidate);
    const parsed = RealmLadderSchema.safeParse(normalized);
    return parsed.success ? [parsed.data] : [];
  });
  if (!ladders.length) return null;
  // 只能有一条主线：第一条 main 保留，其余降为副线。
  let main = false;
  const fixed = ladders.map((ladder) => {
    if (ladder.role === "main" && !main) { main = true; return ladder; }
    return ladder.role === "main" ? { ...ladder, role: "side" as const } : ladder;
  });
  if (!main) fixed[0] = { ...fixed[0]!, role: "main" };
  return { version: 1, source, ladders: fixed, updatedAt: new Date().toISOString() };
}

/** 模型常把级写成字符串数组：「炼气」「筑基（初/中/后）」——统一成对象。 */
function normalizeLadder(candidate: unknown): unknown {
  if (!candidate || typeof candidate !== "object") return candidate;
  const ladder = candidate as Record<string, unknown>;
  const tiers = Array.isArray(ladder.tiers) ? ladder.tiers.map((tier) => typeof tier === "string" ? { name: tier.trim() } : tier) : ladder.tiers;
  return { ...ladder, tiers };
}

/**
 * 解析流派文件「### 力量体系」为默认天梯。两种写法都认：
 * - 箭头链：「**领地发展度**（组织力量）：流民聚落 → 村寨 → 集镇」——每行一条天梯；
 * - 分级列表：「  - **F级(觉醒者)**:刚觉醒……」——连续的加粗子项构成一条天梯。
 */
export function parseGenreRealmLadders(genreBody: string): BookRealmLadders | null {
  const start = genreBody.search(/^###\s*力量体系/mu);
  if (start < 0) return null;
  const rest = genreBody.slice(start).split("\n").slice(1);
  const end = rest.findIndex((line) => /^#{1,3}\s/u.test(line));
  const section = (end >= 0 ? rest.slice(0, end) : rest);
  const ladders: Array<Record<string, unknown>> = [];

  for (const line of section) {
    if (!line.includes("→")) continue;
    const label = /\*\*([^*]+)\*\*/u.exec(line)?.[1]?.trim();
    const chain = line.slice(line.search(/[:：]/u) + 1).split("→")
      .map((part) => part.replace(/\*\*/gu, "").replace(/[（(][^）)]*[）)]/gu, "").replace(/[。；;].*$/u, "").trim())
      .filter((part) => part && part.length <= 16);
    if (chain.length >= 3) ladders.push({ name: label || "境界", tiers: chain.map((name) => ({ name })) });
  }

  if (!ladders.length) {
    const tiers: Array<{ name: string; canDo: string }> = [];
    for (const line of section) {
      const match = /^\s{2,}[-*]\s+\*\*([^*]+)\*\*\s*[:：]?\s*(.*)$/u.exec(line);
      if (match) tiers.push({ name: match[1]!.trim(), canDo: match[2]!.trim().slice(0, 120) });
      else if (tiers.length >= 3 && /^\s*[-*]\s+(常见变体|变体)/u.test(line)) break;
    }
    if (tiers.length >= 3) ladders.push({ name: "境界", tiers });
  }
  return ladders.length ? parseRealmLadders({ ladders }, "genre") : null;
}

/** 渲染进提示词（有界）：主线天梯全列，副线只列级名。 */
export function renderRealmLadders(book: BookRealmLadders | null, maxChars = 1800): string {
  if (!book?.ladders.length) return "";
  const lines: string[] = ["## 境界天梯（本书变强的规则：一级一级往上爬，越级必须有代价）"];
  for (const ladder of book.ladders) {
    if (ladder.role === "main") {
      lines.push(`### 主线 · ${ladder.name}`);
      ladder.tiers.forEach((tier, index) => {
        const detail = [tier.subTiers.length ? `（${tier.subTiers.join("/")}）` : "", tier.canDo && `能做到：${tier.canDo}`, tier.breakthrough && `突破：${tier.breakthrough}`, tier.cost && `代价：${tier.cost}`]
          .filter(Boolean).join("；");
        lines.push(`${index + 1}. ${tier.name}${detail ? ` — ${detail}` : ""}`);
      });
      if (ladder.rules) lines.push(`规则：${ladder.rules}`);
      for (const path of ladder.path) lines.push(`- 第${path.volume}卷：${path.from || "?"} → ${path.to || "?"}${path.breakthroughChapters.length ? `（突破章：${path.breakthroughChapters.join("、")}）` : ""}`);
    } else {
      lines.push(`### 副线 · ${ladder.name}：${ladder.tiers.map((tier) => tier.name).join(" → ")}`);
    }
  }
  const out = lines.join("\n");
  return out.length > maxChars ? `${out.slice(0, maxChars - 1)}…` : out;
}

/** 某个境界在主线天梯里的位次（找不到 -1）。 */
export function tierIndex(ladder: RealmLadder, tierName: string): number {
  const wanted = tierName.trim();
  return ladder.tiers.findIndex((tier) => tier.name === wanted || wanted.startsWith(tier.name));
}

const BREAKTHROUGH_VERBS = /(突破|晋升|晋入|踏入|迈入|跨入|进阶|升到|升至|晋级|成就|凝结|证得|达到|步入|跻身)/u;

/**
 * 从一章正文识别角色突破（零 LLM）：同一句里出现角色名 + 突破动词 + 主线天梯里的某一级，
 * 且这一级高于当前境界，才算突破。宁漏勿错——误判会把角色写崩。
 */
export function detectBreakthroughs(
  chapterText: string,
  ladder: RealmLadder,
  characters: ReadonlyArray<{ readonly name: string; readonly current?: string }>,
): Array<{ name: string; tier: string; evidence: string }> {
  const sentences = chapterText.split(/(?<=[。！？!?\n])/u);
  const out = new Map<string, { name: string; tier: string; evidence: string }>();
  for (const character of characters) {
    if (!character.name) continue;
    const currentIndex = character.current ? tierIndex(ladder, character.current) : -1;
    let best = currentIndex;
    for (const sentence of sentences) {
      if (!sentence.includes(character.name) || !BREAKTHROUGH_VERBS.test(sentence)) continue;
      ladder.tiers.forEach((tier, index) => {
        if (index > best && tier.name.length >= 2 && sentence.includes(tier.name)) {
          best = index;
          out.set(character.name, { name: character.name, tier: tier.name, evidence: sentence.trim().slice(0, 120) });
        }
      });
    }
  }
  return [...out.values()];
}

/** 把一次突破并进角色当前境界（同章同级幂等）。 */
export function applyBreakthrough(previous: CharacterRealm | null, ladderName: string, tier: string, chapter: number, evidence: string): CharacterRealm {
  const history = previous?.history ?? [];
  if (history.some((entry) => entry.tier === tier && entry.chapter === chapter)) return previous!;
  return { ladder: ladderName, current: tier, sinceChapter: chapter, history: [...history, { tier, chapter, evidence }].slice(-20) };
}

export function readCharacterRealm(profileExtra: unknown): CharacterRealm | null {
  const realm = (profileExtra as Record<string, unknown> | null)?.realm as CharacterRealm | undefined;
  return realm && typeof realm.current === "string" && Array.isArray(realm.history) ? realm : null;
}

export function mainLadder(book: BookRealmLadders | null): RealmLadder | null {
  return book?.ladders.find((ladder) => ladder.role === "main") ?? book?.ladders[0] ?? null;
}
