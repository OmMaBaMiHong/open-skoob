#!/usr/bin/env node
/**
 * 生成关系词库：src/tianwang/lexicon/relation-lexicon.json
 *
 * 来源（按可信度）：
 *   1. scripts/relation-lexicon-seeds.json —— 我们审定的种子，优先级最高，冲突以它为准；
 *   2. 哈工大《同义词词林》扩展版 —— `=` 同义组里有种子词、且种子意见一致的，整组扩进来；
 *   3. OpenHowNet（知网）—— 按 DEF 义原映射；一个词的**所有义项**都指向同一类才收；
 *   4. 亲属称谓表、人物关系标签表 —— 亲属称谓整体进 KIN_OF，关系标签经种子/词林判类。
 *
 * 外部词库放在仓库外（体积大，许可证未逐一核实），路径用 SKOOB_LEXICON_DIR 指定，
 * 缺省 ../skoob-research/lexicon/normalized。缺哪份就跳过哪份，只有种子也能生成。
 *
 * 宁缺勿滥：一个词被扩到两个类别就整条丢掉（种子除外）——歧义词交给抽取时的模型判断。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const outFile = join(root, "src/tianwang/lexicon/relation-lexicon.json");
const lexiconDir = resolve(process.env.SKOOB_LEXICON_DIR ?? join(root, "../../../skoob-research/lexicon/normalized"));

const norm = (w) => w.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, "");
const okWord = (w) => w.length >= 1 && w.length <= 12 && /\p{Script=Han}/u.test(w) && !/[0-9a-z]/u.test(w);

/* ── 1. 种子 ── */
const seeds = JSON.parse(readFileSync(join(here, "relation-lexicon-seeds.json"), "utf-8"));
const CATEGORIES = Object.keys(seeds).filter((k) => !k.startsWith("_"));
/** word → [category, source] */
const entries = new Map();
for (const category of CATEGORIES) {
  for (const raw of seeds[category]) {
    const w = norm(raw);
    const prev = entries.get(w);
    if (prev && prev[0] !== category) throw new Error(`种子冲突：${raw} 同时在 ${prev[0]} 与 ${category}`);
    entries.set(w, [category, "seed"]);
  }
}
const seedCount = entries.size;

/** 扩展候选：word → Set(category)，最后只收单一类别的。 */
const proposals = new Map();
const propose = (word, category, source) => {
  const w = norm(word);
  if (!okWord(w) || entries.get(w)?.[1] === "seed") return;
  const slot = proposals.get(w) ?? new Map();
  slot.set(category, source);
  proposals.set(w, slot);
};
const stats = {};
const read = (name) => {
  const path = join(lexiconDir, name);
  if (!existsSync(path)) { stats[name] = "缺失，跳过"; return null; }
  return readFileSync(path, "utf-8");
};

/* ── 2. 词林：code \t marker \t words ── */
const cilin = read("cilin.tsv");
if (cilin) {
  let groups = 0, used = 0;
  for (const line of cilin.split(/\r?\n/u)) {
    if (!line || line.startsWith("#")) continue;
    const [code, marker, words] = line.split("\t");
    if (marker !== "=" || !words) continue;
    groups += 1;
    const members = words.split(/\s+/u).map(norm).filter(Boolean);
    // 词林的同义组对「关系」来说粒度偏粗：单个种子词会把「科学」「心心相印」这种整组拖进敌对。
    // 所以要求锚点够强——至少两个种子词，或种子占全组三成以上——而且组要小。
    if (members.length > 15) continue;
    const anchors = members.map((w) => entries.get(w)).filter((e) => e?.[1] === "seed");
    const cats = new Set(anchors.map((e) => e[0]));
    if (cats.size !== 1) continue;
    if (anchors.length < 2 && anchors.length / members.length < 0.3) continue;
    const [category] = cats;
    used += 1;
    for (const w of members) if ([...w].length >= 2) propose(w, category, `cilin:${code}`);
  }
  stats["cilin.tsv"] = `同义组 ${groups}，有种子锚点且一致的 ${used}`;
}

/* ── 3. 知网：word \t sememes \t en \t pos \t id \t DEF ── */
const HOWNET_RULES = [
  // 顺序即优先级：先判更具体的（配偶先于家庭）。
  ["LOVES", /\{spouse\|配偶\}|\{BeInLove\|恋爱|\{love\|爱恋\}|\{GetMarried\|结婚\}|\{lover\|情人\}/u],
  ["KIN_OF", /\{family\|家庭\}|\{relatives\|亲戚\}|\{kinsman\|亲属\}|\{father\|父\}|\{mother\|母\}|\{sibling\|同胞\}/u],
  ["MENTORS", /\{teach\|教:agent=\{~\}\}|\{study\|学:agent=\{~\}\}|\{teacher\|师\}|\{student\|学生\}|\{disciple\|门徒\}/u],
  ["HOSTILE_TO", /modifier=\{enemy\|敌\}|\{enemy\|敌\}|\{rival\|对手\}|\{hate\|仇恨\}/u],
  ["FRIEND_OF", /modifier=\{friend\|友\}|\{friend\|友\}/u],
  ["ALLIED_WITH", /\{ally\|结盟\}|\{partner\|伙伴\}|\{cooperate\|合作\}/u],
  ["SUBORDINATE_TO", /\{manage\|管理:patient=\{~\}\}|\{servant\|仆\}|\{employee\|员\}|\{follower\|追随者\}/u],
];
const hownet = read("hownet.tsv");
if (hownet) {
  const senses = new Map();
  for (const line of hownet.split(/\r?\n/u)) {
    if (!line || line.startsWith("#")) continue;
    const cols = line.split("\t");
    const word = norm(cols[0] ?? ""), def = cols[5] ?? "";
    if (!okWord(word)) continue;
    // 只看「人」与少数关系动词为中心的定义：{family}/{enemy} 作修饰出现在「离家出走」「谍报」
    // 「七夕节」里，按修饰收会把一堆事件和名物塞进关系类别。
    const headed = /^\{human\|人/u.test(def) || /^\{(ally\|结盟|BeInLove\|恋爱|GetMarried\|结婚|love\|爱恋)\}/u.test(def);
    // 间谍、便衣之类挂着 {enemy} 修饰，但它们是职业，不是「与谁敌对」。
    const occupation = /\{(scout\|侦察|police\|警|detective\|侦探)/u.test(def);
    const hit = headed && !occupation ? HOWNET_RULES.find(([, re]) => re.test(def)) : undefined;
    const list = senses.get(word) ?? [];
    list.push(hit?.[0] ?? null);
    senses.set(word, list);
  }
  let added = 0;
  for (const [word, cats] of senses) {
    // 所有义项都指向同一类才收：「朋友」还有「男/女朋友」一义，就不收。
    if (cats.some((c) => c === null)) continue;
    const unique = new Set(cats);
    if (unique.size !== 1) continue;
    propose(word, [...unique][0], "hownet");
    added += 1;
  }
  stats["hownet.tsv"] = `义项全部一致可归类的词 ${added}`;
}

/* ── 4. 亲属称谓 / 人物关系标签：word \t label \t source ── */
for (const name of ["kinship.tsv", "person-relations.tsv"]) {
  const text = read(name);
  if (!text) continue;
  let added = 0;
  for (const line of text.split(/\r?\n/u)) {
    if (!line || line.startsWith("#")) continue;
    const [word, label] = line.split("\t");
    if (!word) continue;
    if (name === "kinship.tsv") {
      // 亲戚计算器展开的称谓链有 20 万条，「丈人三从堂姑夫」这类长链不会作为关系原词出现；
      // 只收四字以内的常用称谓。配偶类归婚恋。
      if ([...norm(word)].length > 4 || (label ?? "").includes("自称")) continue;
      propose(word, (label ?? "").includes("配偶") ? "LOVES" : "KIN_OF", "kinship");
      added += 1;
      continue;
    }
    // 关系标签：先看标签本身能不能按种子判类，再看词本身。
    const hit = entries.get(norm(label ?? "")) ?? entries.get(norm(word));
    if (hit && hit[0] !== "EVENT") { propose(word, hit[0], `person-relations:${label ?? ""}`); added += 1; }
  }
  stats[name] = `提议 ${added}`;
}

/* ── 收口：只收单一类别的扩展词 ── */
let ambiguous = 0;
for (const [word, cats] of proposals) {
  if (cats.size !== 1) { ambiguous += 1; continue; }
  const [[category, source]] = cats;
  if (!entries.has(word)) entries.set(word, [category, source]);
}

/* ── 5. 知网动作动词（最低优先级）：只补还没着落的词，一律判为事件 ──
 * 把关系词误判成事件，代价只是它变成边上的一条事实；反过来把事件当关系会造出错边。
 * 所以动作表只做兜底，任何更高优先级来源给过类别的词都不动。 */
const actions = read("action-verbs-candidates.txt");
if (actions) {
  let added = 0;
  for (const line of actions.split(/\r?\n/u)) {
    const w = norm(line);
    const len = [...w].length;
    if (len < 2 || len > 4 || !okWord(w) || entries.has(w) || proposals.has(w)) continue;
    entries.set(w, ["EVENT", "hownet-action"]);
    added += 1;
  }
  stats["action-verbs-candidates.txt"] = `补充事件词 ${added}`;
}

const sorted = Object.fromEntries([...entries].sort((a, b) => a[0].localeCompare(b[0], "zh")));
const version = createHash("sha256").update(JSON.stringify(sorted)).digest("hex").slice(0, 16);
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify({ version, entries: sorted })}\n`, "utf-8");

const byCategory = {};
for (const [, [category]] of entries) byCategory[category] = (byCategory[category] ?? 0) + 1;
console.log(JSON.stringify({ out: outFile, version, total: entries.size, seeds: seedCount, ambiguousDropped: ambiguous, byCategory, sources: stats }, null, 2));
