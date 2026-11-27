/**
 * 关系词库 —— 原词 → 关系类别（或「事件」）。
 *
 * 由 `scripts/build-relation-lexicon.mjs` 从现成中文词库融合生成：
 * 哈工大同义词词林扩展版（同义词组扩展）、OpenHowNet（义原）、亲属称谓表、
 * 网文词表，加上我们自己审定的种子词。生成物是 `lexicon/relation-lexicon.json`，
 * 随包发布；同一份词条也灌进向量索引（见天王 RelationLexiconStore），
 * 词库里查不到的新说法走向量近邻。
 *
 * 这里只做确定性的精确查找，同步、零模型调用——拆书热路径与存量迁移都靠它。
 */
import { readFileSync } from "node:fs";
import { relationCategory, RELATED_TO } from "./relation-categories.js";

export const RELATION_EVENT = "EVENT";

export interface RelationLexiconFile {
  readonly version: string;
  /** 原词 → [类别编码或 EVENT, 来源] */
  readonly entries: Readonly<Record<string, readonly [string, string]>>;
}

export interface RelationLexiconEntry {
  readonly word: string;
  readonly category: string;
  readonly source: string;
}

let cache: RelationLexiconFile | undefined;

export function relationLexicon(): RelationLexiconFile {
  if (cache) return cache;
  try {
    cache = JSON.parse(readFileSync(new URL("./lexicon/relation-lexicon.json", import.meta.url), "utf-8")) as RelationLexiconFile;
  } catch {
    cache = { version: "empty", entries: {} };
  }
  return cache;
}

/** 测试用：注入一份词库。 */
export function setRelationLexicon(next: RelationLexiconFile | undefined): void {
  cache = next;
}

export function relationLexiconEntries(): RelationLexiconEntry[] {
  return Object.entries(relationLexicon().entries).map(([word, [category, source]]) => ({ word, category, source }));
}

export function normalizeRelationTerm(term: string): string {
  return term.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, "");
}

/** 常见的包装：「师徒关系」「敌对/利用」「亦敌亦友」。拆成候选依次查。 */
function candidates(term: string): string[] {
  const base = normalizeRelationTerm(term);
  if (!base) return [];
  const out = [base];
  const stripped = base.replace(/(关系|之情|之交|之恩|之仇|关联)$/u, "");
  if (stripped && stripped !== base) out.push(stripped);
  for (const part of base.split(/[/／、,，;；|与和及]/u)) {
    const p = part.trim();
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

export type RelationTermClass =
  | { readonly nature: "relation"; readonly code: string; readonly via: string }
  | { readonly nature: "event"; readonly via: string };

/** 上一代受控表里是一次性动作的编码：迁移存量时按事件处理。 */
const LEGACY_EVENT_CODES = new Set(["HELPS", "RESCUES", "HEALS", "CAUSES"]);
const LEGACY_RELATED_CODES = new Set(["GOVERNED_BY", "DISCOVERED_RELATION"]);

/**
 * 把一个原词归到关系类别或事件。认不出返回 undefined（交给向量近邻）。
 *
 * 优先级：显式声明的事件 → 类别编码/中文名 → 上一代编码 → 词库。
 */
export function classifyRelationTerm(input: {
  readonly kind?: string; readonly label?: string; readonly nature?: string;
}): RelationTermClass | undefined {
  if (input.nature === "event") return { nature: "event", via: "declared" };
  const direct = relationCategory(input.kind);
  if (direct) return { nature: "relation", code: direct.code, via: "category" };
  const upper = input.kind?.trim().toUpperCase() ?? "";
  if (LEGACY_EVENT_CODES.has(upper)) return { nature: "event", via: "legacy-code" };
  if (LEGACY_RELATED_CODES.has(upper)) return { nature: "relation", code: RELATED_TO, via: "legacy-code" };
  const entries = relationLexicon().entries;
  for (const term of [input.label, input.kind]) {
    if (!term) continue;
    for (const candidate of candidates(term)) {
      const hit = entries[candidate];
      if (!hit) continue;
      if (hit[0] === RELATION_EVENT) return { nature: "event", via: `lexicon:${hit[1]}` };
      if (relationCategory(hit[0])) return { nature: "relation", code: hit[0], via: `lexicon:${hit[1]}` };
    }
  }
  // 精确查不到时，看原词里包含的最长已知词（「下令斩杀」含「斩杀」）。只看原词，不看摘要——
  // 摘要里的「他杀了对方的师父」曾让敌对被判成师徒。最长词不唯一或类别打架就放弃。
  for (const term of [input.label, input.kind]) {
    if (!term) continue;
    const text = normalizeRelationTerm(term);
    if ([...text].length < 3) continue;
    let best: { word: string; category: string; source: string } | undefined;
    let tie = false;
    for (let i = 0; i < text.length; i += 1) {
      for (let j = text.length; j >= i + 2; j -= 1) {
        const word = text.slice(i, j);
        if (word === text) continue;
        const hit = entries[word];
        if (!hit) continue;
        if (!best || word.length > best.word.length) { best = { word, category: hit[0], source: hit[1] }; tie = false; }
        else if (word.length === best.word.length && hit[0] !== best.category) tie = true;
        break;
      }
    }
    if (best && !tie) {
      if (best.category === RELATION_EVENT) return { nature: "event", via: `lexicon-part:${best.word}` };
      if (relationCategory(best.category)) return { nature: "relation", code: best.category, via: `lexicon-part:${best.word}` };
    }
  }
  return undefined;
}
