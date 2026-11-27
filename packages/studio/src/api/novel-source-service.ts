/**
 * 母本查询 —— 小说 Skill 的唯一装配处。
 *
 * Skill 只是入口：skill → 书的记录（tianwang_source / book）上的索引目录 → 原处。
 *   - skill 本体、索引目录：PG（唯一真相源，多少台机器都连同一个库）；
 *   - 章节索引、原文：对象存储，键来自索引目录；
 *   - 人物 / 设定 / 循环 / 大纲 / 章节卡 / 关系：Neo4j，一律从 (:Graph {graph_id}) 锚定查。
 *
 * 全进程只装配一次（configureNovelSources），聊天工具、写书流水线、建书、云 API
 * 都拿同一个 novelSkillService()——以前三处各建一个，聊天那份连对象存储都没接，
 * 读的是本机早已不存在的 /data/books/…，查母本全部 ENOENT。
 */
import { BookRealmLaddersSchema, renderRealmLadders, getBookPersistence, type BookRealmLadders } from "@skoob/core";
import {
  TianwangNovelSkillTools,
  sourceRagCollections,
  type NovelGraphAsset,
  type NovelGraphLookup,
  type NovelGraphNeighborhood,
  type NovelGraphPort,
  type NovelNameMatch,
  type NovelSourcePort,
  type SourceReferenceRequest,
  getModeSkill,
  UnifiedBookSkillSchema,
} from "@skoob/core";
import { ACCEPT_SCORE, rankNames, type NameCandidate } from "./novel-source-names.js";
import { readCapabilityFile, readLocatedObject, readNovelLocator, readNovelLocators, queryStrict } from "@skoob/core/db";
import type { AuditGraphPort } from "./deconstruction-audit.js";
import { readEntityDossier } from "./entity-dossier.js";
import { legacyOpeningObservations } from "./deconstruction-view.js";
import { GRAPH_BOOK_FACTS_CYPHER, styleFromGraphFacts, worldviewFromGraphFacts } from "./book-data-from-graph.js";
import { readContributionLocator } from "./template-contribution-reference.js";

export interface NovelSourceDeps {
  /** 混合检索一个检索集合（键来自索引目录）。 */
  readonly searchRag?: NovelSourcePort["searchRag"];
  readonly getGraph?: () => Promise<AuditGraphPort>;
}

/** One published mother-book reference; its team is derived from graphId, never selected separately. */
export interface NovelSourceSelection {
  readonly templateAssetId?: string;
  readonly sourceBookAssetId?: string;
  readonly skillId: string;
  readonly graphId: string;
  readonly sourceBookId: string;
  readonly title: string;
  readonly revision: string;
  readonly indexRevision: string;
}

const NUMERIC_ID_RE = /^[1-9][0-9]{0,18}$/u;
const MAX_BIGINT = 9223372036854775807n;
const NOVEL_SOURCE_SLUG_RE = /^novel-source-(.+)-[0-9a-f]{12}$/u;
const isNumericId = (id: string): boolean => NUMERIC_ID_RE.test(id) && BigInt(id) <= MAX_BIGINT;

/** Metadata only. Callers still authorize the source graph before reading or using its contents. */
export async function readNovelSourceSelections(ids: readonly string[], skipUnpublished = false): Promise<NovelSourceSelection[]> {
  if (!ids.length) return [];
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  const numericIds = uniqueIds.filter(isNumericId);
  const slugIds = uniqueIds.filter((id) => id.startsWith("novel-source-"));
  if (!numericIds.length && !slugIds.length) return [];

  const [bySlug, byNumericId] = await Promise.all([
    slugIds.length
      ? queryStrict<{ id: string; slug: string }>(
        "SELECT id::text,slug FROM asset WHERE type='skill' AND slug=ANY($1::text[]) ORDER BY id DESC", [slugIds])
      : Promise.resolve([]),
    numericIds.length
      ? queryStrict<{ id: string; slug: string }>(
        "SELECT id::text,slug FROM asset WHERE id=ANY($1::bigint[]) AND type='skill' AND slug LIKE 'novel-source-%' ORDER BY id DESC", [numericIds])
      : Promise.resolve([]),
  ]);
  const assetMap = new Map<string, { id: string; slug: string }>();
  for (const row of [...bySlug, ...byNumericId]) assetMap.set(row.id, row);
  const assets = [...assetMap.values()].sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : BigInt(b.id) < BigInt(a.id) ? -1 : 0));
  if (!assets.length) return [];
  const files = await queryStrict<{ asset_id: string; content: string }>(
    "SELECT asset_id::text,content FROM asset_content WHERE asset_id=ANY($1::bigint[]) AND path='novel-skill.json'", [assets.map(a => a.id)]);
  const byId = new Map(files.map(f => [f.asset_id, f.content]));
  const selections: NovelSourceSelection[] = [];
  for (const asset of assets) {
    const raw = byId.get(asset.id);
    if (!raw) continue;
    let skill;
    try { skill = UnifiedBookSkillSchema.parse(JSON.parse(raw)); }
    catch (error) {
      if (!skipUnpublished) throw error;
      continue; // Discovery must not be blocked by another book's unmigrated legacy manifest.
    }
    if (skill.id !== asset.slug) {
      if (skipUnpublished) continue;
      throw new Error(`母本 ${asset.slug} 的发布编号不一致`);
    }
    selections.push({ templateAssetId: asset.id, skillId: skill.id, graphId: skill.graphId, sourceBookId: skill.sourceBookId,
      title: skill.name.replace(/\s*Skill$/u, ""), revision: skill.sourceRevision, indexRevision: skill.indexRevision });
  }
  const books = selections.length ? await queryStrict<{ id: string; slug: string; graph_id: string | null }>(
    "SELECT id::text,slug,graph_id FROM asset WHERE type='book' AND slug=ANY($1::text[])", [selections.map(source => source.sourceBookId)]) : [];
  return ids.flatMap(id => selections.filter(s => s.skillId === id || s.templateAssetId === id)
    .map(source => {
      const matches = books.filter(book => book.slug === source.sourceBookId && (book.graph_id ?? book.slug) === source.graphId);
      return { ...source, sourceBookAssetId: matches.length === 1 ? matches[0]!.id : undefined };
    }));
}

async function readScopedNovelSourceSelections(bookIds: readonly string[]): Promise<NovelSourceSelection[]> {
  const graphSlugs = [...new Set(bookIds.filter(Boolean).map(id => id.replace(/[._]+/gu, "-")))];
  if (!graphSlugs.length) return [];
  const prefixSet = new Set(graphSlugs);
  const matched: Array<{ id: string; slug: string }> = [];
  const seen = new Set<string>();
  const BATCH = 40;
  for (let i = 0; i < graphSlugs.length; i += BATCH) {
    const slice = graphSlugs.slice(i, i + BATCH);
    const clauses: string[] = [];
    const params: string[] = [];
    for (const prefix of slice) {
      // C 排序下 '-' (0x2d) 的紧邻后继字符是 '.' (0x2e)，命中 asset_novel_source_slug_c_idx 范围索引扫描。
      clauses.push(`(slug COLLATE "C" >= $${params.length + 1} AND slug COLLATE "C" < $${params.length + 2})`);
      params.push(`novel-source-${prefix}-`, `novel-source-${prefix}.`);
    }
    const rows = await queryStrict<{ id: string; slug: string }>(
      `SELECT id::text, slug FROM asset
       WHERE type='skill' AND slug LIKE 'novel-source-%' AND (${clauses.join(" OR ")})
       ORDER BY id DESC`, params);
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      const parsed = NOVEL_SOURCE_SLUG_RE.exec(row.slug);
      if (!parsed || !prefixSet.has(parsed[1]!)) continue;
      seen.add(row.id);
      matched.push(row);
    }
  }
  if (!matched.length) return [];
  matched.sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : BigInt(b.id) < BigInt(a.id) ? -1 : 0));
  return readNovelSourceSelections(matched.map(asset => asset.slug), true);
}

/** The caller has already authorized this book. Its locator pins the published Skill. */
export async function resolveNovelSourceSkillId(bookId: string, graphId = bookId): Promise<string | null> {
  const ids = [...new Set([bookId, graphId, bookId.replace(/_/g, "-")].filter(Boolean))];
  if (!ids.length) return null;
  const [sourceLocators, bookLocators] = await Promise.all([
    readNovelLocators("source", ids),
    readNovelLocators("book", ids),
  ]);
  const locators = ids.flatMap(id => [sourceLocators.get(id), bookLocators.get(id)]).filter(locator => locator !== undefined);
  const pinned = locators.find(locator => locator.skill)?.skill;
  if (pinned) return pinned;
  // Older templates may not have a locator link yet. Only load manifests in this book's indexed prefix range.
  const sources = await readScopedNovelSourceSelections(ids);
  return sources.find(source => (ids.includes(source.sourceBookId) || ids.includes(source.graphId))
    && (!locators.length || locators.some(locator => locator.graphId === source.graphId && locator.indexRevision === source.indexRevision)))?.skillId ?? null;
}

/** Discovery preserves separate public/private graphs. It does not grant reuse rights or start a task. */
export async function findPublishedNovelSources(ownerId: string, filter: { title?: string; bookId?: string }): Promise<NovelSourceSelection[]> {
  const clauses = [
    "type='book'",
    `(creator_user_id=$1 OR (visibility='public' AND (unlock_price_yuan=0
        OR EXISTS (SELECT 1 FROM decon_reuse_grant g WHERE g.asset_id=asset.id AND g.user_id=$1))))`,
  ];
  const params: unknown[] = [ownerId];
  if (filter.bookId) {
    params.push(filter.bookId);
    clauses.push(`(slug=$${params.length} OR graph_id=$${params.length})`);
  }
  const titleQuery = filter.title?.trim();
  if (titleQuery) {
    params.push(`%${titleQuery}%`);
    clauses.push(`title ILIKE $${params.length}`);
  }
  const books = await queryStrict<{ slug: string; graph_id: string | null; title: string }>(
    `SELECT slug,graph_id,title FROM asset WHERE ${clauses.join(" AND ")}`, params);
  if (!books.length) return [];

  const lookupKeys = [...new Set(books.flatMap(book => [book.graph_id, book.slug, book.slug.replace(/_/g, "-")].filter((v): v is string => Boolean(v))))];
  const [sourceLocators, bookLocators] = await Promise.all([
    readNovelLocators("source", lookupKeys),
    readNovelLocators("book", lookupKeys),
  ]);
  const pinnedSkillIds: string[] = [];
  const unpinnedBookIds: string[] = [];
  for (const book of books) {
    const candidates = [book.graph_id, book.slug, book.slug.replace(/_/g, "-")].filter((v): v is string => Boolean(v));
    let skill: string | undefined;
    for (const key of candidates) {
      const loc = sourceLocators.get(key) ?? bookLocators.get(key);
      if (loc?.skill) { skill = loc.skill; break; }
    }
    if (skill) pinnedSkillIds.push(skill);
    else unpinnedBookIds.push(book.graph_id ?? book.slug);
  }
  const [pinnedSources, fallbackSources] = await Promise.all([
    pinnedSkillIds.length ? readNovelSourceSelections([...new Set(pinnedSkillIds)], true) : Promise.resolve([]),
    unpinnedBookIds.length ? readScopedNovelSourceSelections(unpinnedBookIds) : Promise.resolve([]),
  ]);
  const sources = [...pinnedSources, ...fallbackSources];
  const seen = new Set<string>();
  return sources.flatMap(source => {
    const book = books.find(b => b.graph_id ? b.graph_id === source.graphId : b.slug === source.graphId || b.slug === source.sourceBookId);
    if (!book || seen.has(source.graphId)
      || (filter.bookId && ![book.slug, source.graphId, source.sourceBookId].includes(filter.bookId))
      || (titleQuery && !book.title.toLocaleLowerCase().includes(titleQuery.toLocaleLowerCase()))) return [];
    const locators = [book.graph_id, book.slug, book.slug.replace(/_/g, "-")]
      .flatMap(key => key ? [sourceLocators.get(key), bookLocators.get(key)] : [])
      .filter(locator => locator !== undefined);
    if (locators.length && !locators.some(locator => locator.graphId === source.graphId
      && locator.indexRevision === source.indexRevision && (!locator.skill || locator.skill === source.skillId))) return [];
    seen.add(source.graphId);
    return [{ ...source, title: book.title }];
  });
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const num = (v: unknown): number => {
  const maybe = v as { toNumber?: () => number } | null;
  return typeof maybe?.toNumber === "function" ? maybe.toNumber() : Number(v ?? 0);
};

const WORLDVIEW_NAMES = new Set(["世界观", "世界设定", "worldview", "力量体系", "修炼体系"]);

/** 一本书里能按名字找的东西：人物/势力/功法/设定（Entity）、循环、逆向大纲。按 Graph 锚定读，短时缓存。 */
const candidateCache = new Map<string, { at: number; list: NameCandidate[] }>();
async function nameCandidates(graph: AuditGraphPort, graphId: string): Promise<NameCandidate[]> {
  const cached = candidateCache.get(graphId);
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.list;
  const list = await fetchNameCandidates(graph, graphId);
  candidateCache.set(graphId, { at: Date.now(), list });
  return list;
}

/** 不走缓存的现查版：每章素材包这类一次性路径用——缓存会把 mock/拆书更新的名单钉住十分钟。 */
async function fetchNameCandidates(graph: AuditGraphPort, graphId: string): Promise<NameCandidate[]> {
  const [entities, cycles, outlines] = await Promise.all([
    graph.executeRead<{ id: string; name: string; kind: string; aliases: unknown; weight: unknown }>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(e:Entity {graph_id:$graphId})
       RETURN coalesce(e.entity_uid,e.entity_id,elementId(e)) AS id, e.name AS name,
              coalesce(e.type_label, e.type, '') AS kind, coalesce(e.aliases, []) AS aliases, coalesce(e.plot_weight, 0) AS weight`, { graphId }),
    graph.executeRead<{ id: string; name: string }>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_CYCLE]->(c:Cycle) WHERE coalesce(c.current,true) AND c.title IS NOT NULL
       RETURN coalesce(c.cycle_id, c.id) AS id, c.title AS name`, { graphId }),
    graph.executeRead<{ id: string; name: string; kind: string }>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_OUTLINE]->(o:Outline) WHERE coalesce(o.current,true)
       RETURN o.outline_id AS id, coalesce(o.title, o.kind) AS name, coalesce(o.kind,'') AS kind`, { graphId }),
  ]);
  return [
    ...entities.filter((e) => e.name).map((e) => ({
      id: `entity:${e.id}`, name: e.name, kind: e.kind || "设定",
      aliases: Array.isArray(e.aliases) ? e.aliases.filter((a): a is string => typeof a === "string" && Boolean(a.trim())) : [],
      weight: num(e.weight),
    })),
    ...cycles.filter((c) => c.name).map((c) => ({ id: `cycle:${c.id}`, name: c.name, kind: "循环", aliases: [], weight: 0 })),
    ...outlines.filter((o) => o.name).map((o) => ({ id: `outline:${o.id}`, name: o.name, kind: "逆向大纲", aliases: o.kind ? [o.kind] : [], weight: 0 })),
  ];
}

type Search = () => NovelSourceDeps["searchRag"];

/**
 * 名字 → 候选。名字够像（原名/别名/拼音/字形/包含）就采用并说明怎么匹配的；
 * 不够像给最接近的几个——说的是一段描述（「那个放贷的执事」）时，候选来自语义检索。
 */
async function resolveName(graph: AuditGraphPort, graphId: string, query: string, search: Search): Promise<
  | { readonly candidate: NameCandidate; readonly match?: NovelNameMatch }
  | { readonly candidate: null; readonly suggestions: Array<{ name: string; kind: string }> }
> {
  const candidates = await nameCandidates(graph, graphId);
  const ranked = rankNames(query, candidates);
  const best = ranked[0];
  const matchOf = (m: { candidate: NameCandidate; score: number; by: string }): NovelNameMatch | undefined =>
    m.by === "原名" ? undefined : { query, matched: m.candidate.name, by: m.by, score: Math.round(m.score * 100) / 100 };
  if (best && best.score >= ACCEPT_SCORE) return { candidate: best.candidate, ...(matchOf(best) ? { match: matchOf(best)! } : {}) };

  // 语义近似：检索失败不影响给候选。
  let semantic: NameCandidate[] = [];
  const searchRag = search();
  if (searchRag) {
    const keys = sourceRagCollections(graphId);
    const hits = (await Promise.all([keys.agents, keys.structure].map((key) =>
      searchRag(key, query, 5).catch((error: unknown) => {
        console.warn(`[novel-source] 语义找名字失败（${key}）：${error instanceof Error ? error.message : String(error)}`);
        return [];
      })))).flat().sort((a, b) => b.score - a.score);
    const byName = new Map(candidates.map((c) => [c.name, c]));
    semantic = [...new Set(hits.map((h) => h.title.trim()))].map((t) => byName.get(t)).filter((c): c is NameCandidate => Boolean(c));
  }
  // 语义近似只作推荐，不自动认定——乱说一句也总能「语义最近」到某个东西，那是张冠李戴。
  const nameFirst = best && best.score >= 0.5;
  const suggestions = [...(nameFirst ? [...ranked.map((m) => m.candidate), ...semantic] : [...semantic, ...ranked.map((m) => m.candidate)])]
    .filter((c, i, all) => all.findIndex((x) => x.id === c.id) === i)
    .slice(0, 5)
    .map((c) => ({ name: c.name, kind: c.kind }));
  return { candidate: null, suggestions };
}

async function assetOf(graph: AuditGraphPort, graphId: string, candidate: NameCandidate): Promise<NovelGraphAsset | null> {
  const [type, ...rest] = candidate.id.split(":");
  const id = rest.join(":");
  if (type === "entity") {
    const dossier = await readEntityDossier(graph, graphId, id);
    if (!dossier) return null;
    const { chapters, ...fields } = dossier;
    return { kind: dossier.kind, name: dossier.name, record: { ...fields, chapters: chapters.slice(0, 30) } };
  }
  if (type === "cycle") {
    const [row] = await graph.executeRead<{ c: Record<string, unknown> }>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_CYCLE]->(c:Cycle) WHERE coalesce(c.cycle_id, c.id) = $id RETURN properties(c) AS c LIMIT 1`, { graphId, id });
    return row ? { kind: "循环", name: candidate.name, record: row.c } : null;
  }
  const [row] = await graph.executeRead<{ o: Record<string, unknown> }>(
    `MATCH (:Graph {graph_id:$graphId})-[:HAS_OUTLINE]->(o:Outline) WHERE o.outline_id = $id RETURN properties(o) AS o LIMIT 1`, { graphId, id });
  return row ? { kind: "逆向大纲", name: candidate.name, record: row.o } : null;
}

function createGraphPort(getGraph: () => Promise<AuditGraphPort>, search: Search): NovelGraphPort {
  return {
    async readAsset(graphId, name): Promise<NovelGraphLookup<NovelGraphAsset>> {
      const graph = await getGraph();
      const key = name.trim();
      const chapterRef = /^chapter-(\d+)$/u.exec(key);
      if (chapterRef) {
        const chapterNumber = Number(chapterRef[1]);
        const [chapter] = await readSemanticChapterCards(graph, graphId, [chapterNumber], { openingDetails: true, writingTechniques: true, allowMissing: true });
        if (!chapter) return { found: null, suggestions: [] };
        const { row, goldenLines, openingObservations, techniques } = chapter[1];
        return { found: {
          kind: "章节卡",
          name: str(row.title) || `第${chapterNumber}章`,
          record: {
            graphId,
            chapterNumber,
            summary: str(row.summary),
            hooks: stringList(row.hooks),
            hookType: str(row.hookType),
            events: stringList(row.events),
            foreshadowPlanted: stringList(row.planted),
            foreshadowPaid: stringList(row.paid),
            rhythm: str(row.rhythm),
            purpose: str(row.purpose),
            stateChanges: stringList(row.stateChanges),
            nextBridge: str(row.nextBridge),
            emotionIntensity: num(row.intensity),
            climax: str(row.climax),
            place: str(row.place),
            goldenLines,
            openingObservations,
            writingTechniques: techniques,
          },
        } };
      }
      if (WORLDVIEW_NAMES.has(key)) {
        const [g] = await graph.executeRead<Record<string, unknown>>(GRAPH_BOOK_FACTS_CYPHER, { graphId });
        if (g) return { found: { kind: "世界观", name: "世界观", record: worldviewFromGraphFacts(g) } };
      }
      const resolved = await resolveName(graph, graphId, key, search);
      if (!resolved.candidate) return { found: null, suggestions: resolved.suggestions };
      const asset = await assetOf(graph, graphId, resolved.candidate);
      if (!asset) return { found: null, suggestions: [{ name: resolved.candidate.name, kind: resolved.candidate.kind }] };
      return { found: asset, ...(resolved.match ? { match: resolved.match } : {}) };
    },

    async explore(graphId, name): Promise<NovelGraphLookup<NovelGraphNeighborhood>> {
      const graph = await getGraph();
      const resolved = await resolveName(graph, graphId, name.trim(), search);
      if (!resolved.candidate) return { found: null, suggestions: resolved.suggestions };
      if (!resolved.candidate.id.startsWith("entity:")) {
        const asset = await assetOf(graph, graphId, resolved.candidate);
        return asset
          ? { found: { node: asset, neighbors: [] }, ...(resolved.match ? { match: resolved.match } : {}) }
          : { found: null, suggestions: [] };
      }
      const dossier = await readEntityDossier(graph, graphId, resolved.candidate.id.slice("entity:".length));
      if (!dossier) return { found: null, suggestions: [{ name: resolved.candidate.name, kind: resolved.candidate.kind }] };
      return {
        found: {
          node: { kind: dossier.kind, name: dossier.name, record: { summary: dossier.summary, aliases: dossier.aliases, highlights: dossier.highlights } },
          neighbors: dossier.relations.map((row) => ({
            name: row.name,
            kind: row.kind,
            relation: [row.category, ...row.labels].filter(Boolean).join("·"),
            direction: row.direction === "incoming" ? "incoming" as const : "outgoing" as const,
            evidence: row.evidence.slice(0, 3),
          })),
        },
        ...(resolved.match ? { match: resolved.match } : {}),
      };
    },

    async searchReferenceChapters(graphId, query, limit) {
      const graph = await getGraph();
      const terms = [...new Set(Array.from(new Intl.Segmenter("zh", { granularity: "word" }).segment(query.toLowerCase()))
        .filter(value => value.isWordLike).map(value => value.segment))];
      const rows = await graph.executeRead<{ number: unknown; title: string; summary: string }>(
        `MATCH (:Graph {graph_id:$graphId})-[:HAS_CHAPTER]->(c:Chapter)
         WITH c.number AS number, coalesce(c.title,'') AS title, coalesce(c.summary,'') AS summary
         WITH number, title, summary, toLower(title + ' ' + summary) AS content
         RETURN number, title, summary
         ORDER BY size([term IN $terms WHERE content CONTAINS term]) DESC, number
         LIMIT toInteger($limit)`, { graphId, terms, limit });
      return rows.map(row => ({ chapterNumber: num(row.number), title: row.title, summary: row.summary }));
    },

    async chapterCards(graphId, chapterNumbers) {
      if (chapterNumbers.length === 0) return new Map();
      const graph = await getGraph();
      const rows = await graph.executeRead<{ number: unknown; title: string; summary: string }>(
        `MATCH (:Graph {graph_id:$graphId})-[:HAS_CHAPTER]->(c:Chapter) WHERE c.number IN $numbers
         RETURN c.number AS number, coalesce(c.title,'') AS title, coalesce(c.summary,'') AS summary`,
        { graphId, numbers: [...new Set(chapterNumbers)] });
      return new Map(rows.map((row) => [num(row.number), { title: str(row.title), summary: str(row.summary) }]));
    },
  };
}

let deps: NovelSourceDeps = {};
let graphPort: { readonly getGraph: () => Promise<AuditGraphPort>; readonly port: NovelGraphPort } | null = null;
let graphGetter: (() => Promise<AuditGraphPort>) | undefined;

/**
 * 全进程只有一个查询端，依赖在**调用时**才取。
 *
 * 天王运行时比 HTTP 服务先建（server.ts 里先 createStudioTianwangRuntime 再
 * createStudioServer），它在构造时就拿走了查询端；如果依赖在构造时就定死，
 * 它拿到的永远是没装配检索与图谱的那一份。
 */
const livePort: NovelSourcePort = {
  async readSkillFile(skillId) {
    const raw = await readCapabilityFile(skillId, "novel-skill.json");
    if (raw) {
      const skill = UnifiedBookSkillSchema.parse(JSON.parse(raw));
      const { assertGraphAccessInContext } = await import("./resource-access.js");
      await assertGraphAccessInContext(skill.graphId, true);
    }
    return raw;
  },
  readLocator: async (ref) => await readContributionLocator(ref.id) ?? await readNovelLocator(ref.kind, ref.id),
  readObject: (key) => readLocatedObject(key),
  searchRag: (collectionKey, query, limit) => {
    if (!deps.searchRag) throw new Error("小说检索未配置（需要 SKOOB_NEO4J_*）。");
    return deps.searchRag(collectionKey, query, limit);
  },
  get graph() {
    if (!deps.getGraph) return undefined;
    if (graphPort?.getGraph !== deps.getGraph) graphPort = { getGraph: deps.getGraph, port: createGraphPort(deps.getGraph, () => deps.searchRag) };
    return graphPort.port;
  },
};
const service = new TianwangNovelSkillTools({ port: livePort });

/** 清除某本母本或全量候选名缓存（拆书重新发布、切换图谱依赖时调用）。 */
export function invalidateNovelSourceCache(graphId?: string): void {
  if (graphId) candidateCache.delete(graphId);
  else candidateCache.clear();
}

/** 进程启动时装配一次（之前拿走查询端的调用方也立即生效）。 */
export function configureNovelSources(next: NovelSourceDeps): void {
  deps = next;
  graphGetter = next.getGraph;
  candidateCache.clear();
}

/** 全进程共用的小说 Skill 查询端。 */
export function novelSkillService(): TianwangNovelSkillTools {
  return service;
}

/**
 * 母本的书级事实，按 skill 的链接到图谱现查：世界观、文风、逆向大纲、主要角色。
 * 建书时给 foundation 的母本参照、文风指南都从这里取，不读 skill 里的快照。
 */
export interface NovelSourceFacts {
  readonly skillId: string;
  readonly title: string;
  readonly graphId: string;
  readonly style: Record<string, unknown>;
  readonly worldview: ReturnType<typeof worldviewFromGraphFacts>;
  readonly outlines: ReadonlyArray<{ readonly kind: string; readonly title: string; readonly summary: string }>;
  readonly majors: ReadonlyArray<{ readonly name: string; readonly type: string; readonly persona: string; readonly plotWeight: number }>;
}

export async function readNovelSourceFacts(skillId: string, options: { readonly majors?: number } = {}): Promise<NovelSourceFacts> {
  const { skill, locator } = await novelSkillService().locate(skillId);
  if (!graphGetter) throw new Error("小说图谱查询未配置（需要 SKOOB_NEO4J_*）。");
  const graph = await graphGetter();
  const params = { graphId: locator.graphId, limit: options.majors ?? 20 };
  const [facts, outlines, majors] = await Promise.all([
    graph.executeRead<Record<string, unknown>>(GRAPH_BOOK_FACTS_CYPHER, params),
    graph.executeRead<{ kind: string; title: string; summary: string }>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_OUTLINE]->(o:Outline) WHERE coalesce(o.current,true)
       RETURN coalesce(o.kind,'') AS kind, coalesce(o.title,'') AS title, coalesce(o.summary,'') AS summary`, params),
    graph.executeRead<{ name: string; type: string; persona: string; plotWeight: unknown }>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(e:Entity) WHERE e.tier = 'major'
       RETURN e.name AS name, coalesce(e.agent_type, e.agentType, e.type, '') AS type,
              coalesce(e.persona,'') AS persona, coalesce(e.plot_weight,0) AS plotWeight
       ORDER BY plotWeight DESC LIMIT toInteger($limit)`, params),
  ]);
  const g = facts[0] ?? {};
  return {
    skillId: skill.id,
    title: skill.name.replace(/\s*Skill$/u, ""),
    graphId: locator.graphId,
    style: styleFromGraphFacts(g),
    worldview: worldviewFromGraphFacts(g),
    outlines: outlines.filter((o) => o.kind || o.title),
    majors: majors.map((m) => ({ name: m.name, type: m.type, persona: m.persona, plotWeight: num(m.plotWeight) })),
  };
}

/** 母本书级事实 → 给模型看的参照块（世界观、故事引擎、主要角色）。 */
export function renderNovelSourceFacts(facts: NovelSourceFacts): string {
  const wv = facts.worldview;
  const worldview = [
    wv.setting,
    wv.era ? `时代：${wv.era}` : "",
    wv.powerSystem ? `力量体系：${wv.powerSystem}` : "",
    wv.socialOrder ? `社会秩序：${wv.socialOrder}` : "",
    wv.coreConflict ? `核心冲突：${wv.coreConflict}` : "",
    wv.hardRules.length ? `硬规则：${wv.hardRules.join("；")}` : "",
  ].filter(Boolean).join("\n");
  return [
    `## 母本《${facts.title}》（${facts.skillId}，图谱 ${facts.graphId}）`,
    worldview && `### 世界观\n${worldview}`,
    Object.values(facts.style).some(Boolean) ? `### 文风\n${JSON.stringify(facts.style)}` : "",
    facts.outlines.length ? `### 故事引擎（逆向大纲）\n${facts.outlines.map((o) => `- ${o.title || o.kind}：${o.summary}`).join("\n")}` : "",
    facts.majors.length ? `### 主要角色（其余按需检索）\n${facts.majors.map((m) => `- ${m.name}（${m.type}）：${m.persona}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

export interface NovelSourceCreationContext {
  readonly sourceKind: "source" | "book";
  readonly sourceId: string;
  readonly skillId: string;
  readonly graphId: string;
  readonly title: string;
  readonly genre: string;
  readonly genreLabel: string;
  readonly subGenre: string;
  readonly synopsis: string;
  readonly style: ReturnType<typeof styleFromGraphFacts>;
  readonly worldview: ReturnType<typeof worldviewFromGraphFacts>;
  /** 天梯师提炼的境界天梯（没有升级线或旧书未提炼为 null）。 */
  readonly realmLadder: BookRealmLadders | null;
  readonly opening: {
    readonly protagonistDebut: string;
    readonly goldFinger: string;
    readonly firstHook: { readonly type: string; readonly chapter: number | null };
    readonly approach: string;
    readonly observations: ReadonlyArray<{
      readonly dimension: string;
      readonly finding: string;
      readonly chapter?: number;
      readonly position?: number;
    }>;
    readonly cautions: ReadonlyArray<string>;
    readonly platformFit: string;
  };
  readonly outlines: ReadonlyArray<{
    readonly id: string;
    readonly kind: string;
    readonly title: string;
    readonly summary: string;
    readonly evidenceNodeIds: ReadonlyArray<string>;
    readonly structuredFields: ReadonlyArray<{ readonly key: string; readonly value: string }>;
  }>;
  readonly onDemandCatalog: ReadonlyArray<{ readonly kind: string; readonly label: string; readonly retrieval: string }>;
}

const NOVEL_SOURCE_ON_DEMAND_CATALOG: NovelSourceCreationContext["onDemandCatalog"] = [
  { kind: "chapter-cards", label: "章节卡（摘要、事件、章末钩子、伏笔、开篇技法）", retrieval: "先 query_novel_index 做语义检索，取命中结果的 chapterStart=N，再调用 read_novel_asset(assetId=chapter-N) 读取该章完整拆书卡；不在启动时全量装载。" },
  { kind: "opening-quotes", label: "开篇金句原文", retrieval: "只在需要核对具体原句时，按 chapter-N 显式调用 read_novel_asset；写作阶段上下文只带写法分析，不预载金句原文。" },
  { kind: "hooks", label: "全书钩子", retrieval: "从阶段语义命中的章节卡读取，不全量加载整本书的钩子列表。" },
  { kind: "events", label: "全书事件流", retrieval: "从阶段语义命中的章节卡读取，不全量加载整本书的事件列表。" },
  { kind: "cycles", label: "循环与故事骨架", retrieval: "按本书当前章节范围换算到每个母本的章节范围，读取该范围内全部重叠循环；范围没有重叠项时取最近的一项。每个已选循环保留完整字段，不抽样、不截断。" },
  { kind: "foreshadows", label: "伏笔", retrieval: "按涉及章节和当前剧情需要查询。" },
  { kind: "writing-knowledge", label: "写法与分类", retrieval: "按本阶段问题定向查询，不在启动时加载全书写法观察。" },
  { kind: "characters-and-settings", label: "人物、势力、地点与设定", retrieval: "按名称或创作问题查询具体档案；需要时再查关系。" },
];

function jsonRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function parseOutlinePayload(value: unknown, skillId: string, outlineId: string): Record<string, unknown> {
  if (value === null || value === undefined || value === "") return {};
  if (typeof value !== "string") {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    throw new Error(`母本 ${skillId} 的逆向大纲 ${outlineId} payload_json 不是对象，无法完整读取。`);
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    throw new Error(`母本 ${skillId} 的逆向大纲 ${outlineId} payload_json 格式损坏，无法完整读取。`);
  }
  throw new Error(`母本 ${skillId} 的逆向大纲 ${outlineId} payload_json 不是对象，无法完整读取。`);
}

function outlineStructuredFields(payload: Record<string, unknown>): Array<{ key: string; value: string }> {
  const omitted = new Set([
    "id", "outlineid", "kind", "type", "title", "summary", "evidencenodeids", "evidencerefs",
    "sourcepath", "startoffset", "endoffset", "contentsha256", "goldenlines", "openingline",
  ]);
  return Object.entries(payload).flatMap(([key, value]) => {
    if (omitted.has(key.toLowerCase()) || /(?:rawtext|originaltext|sourcetext|excerpt|quote)$/iu.test(key) || value === null || value === undefined) return [];
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    return serialized ? [{ key, value: serialized }] : [];
  });
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) : [];
}

function optionalNumber(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const parsed = num(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function openingReportRows(report: Record<string, unknown>): unknown[] {
  return Array.isArray(report.observations)
    ? report.observations
    : legacyOpeningObservations(report, { includeSourceQuotes: false });
}

function outlineEvidenceNodeIds(payload: Record<string, unknown>): string[] {
  const direct = stringList(payload.evidenceNodeIds);
  if (direct.length) return direct;
  if (!Array.isArray(payload.evidenceRefs)) return [];
  return payload.evidenceRefs.flatMap((ref) => {
    if (!ref || typeof ref !== "object" || Array.isArray(ref)) return [];
    const nodeId = (ref as Record<string, unknown>).nodeId;
    return typeof nodeId === "string" && nodeId.trim() ? [nodeId] : [];
  });
}

/**
 * 意图卡与创作启动的母本核心资料。只读书级画像、开篇分析和全部逆向大纲；
 * 不查人物、章节、关系或正文。每项按真实 Skill locator 的 sourceId/graphId 锚定。
 */
export async function readNovelSourceCreationContexts(skillIds: readonly string[]): Promise<NovelSourceCreationContext[]> {
  const selected = [...new Set(skillIds.filter((id) => id.startsWith("novel-source-")))];
  return Promise.all(selected.map(async (skillId) => {
    const { skill, locator } = await novelSkillService().locate(skillId);
    if (!graphGetter) throw new Error(`母本 ${skillId} 的图谱查询未配置（需要 SKOOB_NEO4J_*）。`);
    const graph = await graphGetter();
    const [bookRows, profileRows, goldenRows, outlineRows] = await Promise.all([
      graph.executeRead<Record<string, unknown>>(GRAPH_BOOK_FACTS_CYPHER, { graphId: locator.graphId }),
      graph.executeRead<Record<string, unknown>>(
        `MATCH (g:Graph {graph_id:$graphId})
         RETURN coalesce(g.sub_genre,'') AS subGenre,
                coalesce(g.protagonist_debut,'') AS protagonistDebut,
                coalesce(g.gold_finger,'') AS goldFinger,
                coalesce(g.realm_ladder,'') AS realmLadder LIMIT 1`, { graphId: locator.graphId }),
      graph.executeRead<{ report: unknown; goldFingerActual: unknown }>(
        `MATCH (:Graph {graph_id:$graphId})-[:HAS_GOLDEN_THREE]->(t:GoldenThree)
         RETURN coalesce(t.report,'{}') AS report, coalesce(t.gold_finger_actual,'') AS goldFingerActual LIMIT 1`,
        { graphId: locator.graphId }),
      graph.executeRead<{ id: unknown; kind: unknown; title: unknown; summary: unknown; payloadJson: unknown }>(
        `MATCH (:Graph {graph_id:$graphId})-[:HAS_OUTLINE]->(o:Outline)
         WHERE coalesce(o.current,true)
         RETURN coalesce(o.outline_id,o.id,elementId(o)) AS id,
                coalesce(o.kind,'') AS kind, coalesce(o.title,'') AS title,
                coalesce(o.summary,'') AS summary, coalesce(o.payload_json,'{}') AS payloadJson
         ORDER BY coalesce(o.position,0), coalesce(o.kind,''), coalesce(o.outline_id,o.id,'')`,
        { graphId: locator.graphId }),
    ]);
    const book = bookRows[0];
    if (!book) throw new Error(`母本 ${skillId} 对应的图谱 ${locator.graphId} 不存在，无法读取创作核心资料。`);
    const openingProfile = profileRows[0] ?? {};
    const reportRow = goldenRows[0];
    const report = jsonRecord(reportRow?.report);
    const firstHook = jsonRecord(book.firstHook);
    const firstHookChapter = optionalNumber(firstHook.chapter);
    const observations = openingReportRows(report).flatMap((value) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return [];
        const observation = value as Record<string, unknown>;
        const dimension = str(observation.dimension);
        const finding = str(observation.finding);
        if (!dimension || !finding) return [];
        const chapter = optionalNumber(observation.chapter);
        const position = optionalNumber(observation.position);
        return [{ dimension, finding, ...(chapter === undefined ? {} : { chapter }), ...(position === undefined ? {} : { position }) }];
      });
    const outlines = outlineRows.map((row) => {
      const id = str(row.id);
      if (!id) throw new Error(`母本 ${skillId} 的逆向大纲记录缺少可追溯 ID，不能静默跳过。`);
      const payload = parseOutlinePayload(row.payloadJson, skillId, id);
      return {
        id, kind: str(row.kind) || str(payload.kind) || str(payload.type), title: str(row.title) || str(payload.title), summary: String(row.summary || payload.summary || ""),
        evidenceNodeIds: outlineEvidenceNodeIds(payload),
        structuredFields: outlineStructuredFields(payload),
      };
    });
    const graphFactsForStyle = { ...book, firstHook: "{}" };
    return {
      sourceKind: locator.kind,
      sourceId: locator.id,
      skillId: skill.id,
      graphId: locator.graphId,
      title: skill.name.replace(/\s*Skill$/u, ""),
      genre: str(book.genre),
      genreLabel: str(book.genreLabel),
      subGenre: str(openingProfile.subGenre),
      synopsis: str(book.storyFrame) || str(book.seed),
      style: styleFromGraphFacts(graphFactsForStyle),
      worldview: worldviewFromGraphFacts(book),
      realmLadder: parseStoredRealmLadders(openingProfile.realmLadder),
      opening: {
        protagonistDebut: str(openingProfile.protagonistDebut),
        goldFinger: str(openingProfile.goldFinger) || str(reportRow?.goldFingerActual),
        firstHook: { type: str(firstHook.type), chapter: firstHookChapter ?? null },
        approach: str(report.openingApproach),
        observations,
        cautions: stringList(report.cautions),
        platformFit: str(report.platformFit),
      },
      outlines,
      onDemandCatalog: NOVEL_SOURCE_ON_DEMAND_CATALOG,
    };
  }));
}

/** 将已拆出的核心结构完整渲染；原文证据和开篇金句不进入创作上下文。 */
export function renderNovelSourceCreationContexts(contexts: readonly NovelSourceCreationContext[]): string {
  return contexts.map((context) => {
    const lines = [
      `## 母本《${context.title}》 [source:${context.sourceKind}:${context.sourceId}; skill:${context.skillId}; graph:${context.graphId}]`,
      `题材：${[context.genreLabel, context.subGenre].filter(Boolean).join(" · ") || context.genre}`,
      context.synopsis && `故事概况：${context.synopsis}`,
      `### 文风分类`,
      ...Object.entries(context.style).filter(([, value]) => typeof value === "string" && value.trim()).map(([key, value]) => `- ${key}：${value}`),
      `### 世界观`,
      context.worldview.setting,
      context.worldview.era && `时代：${context.worldview.era}`,
      context.worldview.powerSystem && `力量体系：${context.worldview.powerSystem}`,
      context.worldview.socialOrder && `社会秩序：${context.worldview.socialOrder}`,
      context.worldview.coreConflict && `核心冲突：${context.worldview.coreConflict}`,
      context.worldview.hardRules.length && `硬规则：${context.worldview.hardRules.join("；")}`,
      // 境界天梯（天梯师提炼）：同人 / 续作原样继承，魔改按映射改名改规则，原创只参考结构与节奏。
      context.realmLadder && `${renderRealmLadders(context.realmLadder, 1500).replace(/^## /u, "### 母本")}\n（同人 / 续作沿用这套天梯；魔改默认沿用母本修炼与战斗体系，仅按已确认改造映射修改；融合明确主母本与体系冲突裁决。）`,
      // 金手指是母本的核心设定，留在世界观里；开篇 / 黄金三章写法不再进二创上下文（2026-10-01：
      // 每章开头按《小说正文》同一个金句开场标准写，不单设黄金三章，也少塞提示词）。
      context.opening.goldFinger && `金手指：${context.opening.goldFinger}`,
      `### 逆向大纲（完整已拆产物）`,
      ...context.outlines.filter((outline) => outline.id !== "realm-ladder").map((outline) => [
        `- [${outline.kind}] ${outline.title}（${outline.id}）`,
        outline.summary && `  ${outline.summary}`,
        ...outline.structuredFields.map((field) => `  ${field.key}: ${field.value}`),
        outline.evidenceNodeIds.length ? `  来源章节节点：${outline.evidenceNodeIds.join("、")}` : "",
      ].filter(Boolean).join("\n")),
      `### 后续资料目录（按阶段与问题检索）`,
      ...context.onDemandCatalog.map((item) => `- ${item.label}：${item.retrieval}`),
    ];
    return lines.filter((line): line is string => typeof line === "string" && Boolean(line)).join("\n");
  }).join("\n\n");
}

interface SourceCycleRow {
  title: string; summary: string; goal: string; coreConflict: string; startState: string; escalations: string;
  midpointReversal: string; climax: string; settlement: string; endState: string; nextHook: string;
  start: unknown; end: unknown;
}

interface SourceChapterRow {
  number: unknown;
  title: string;
  summary: string;
  hooks: unknown;
  hookType: string;
  events: unknown;
  planted: unknown;
  paid: unknown;
  rhythm: string;
  purpose: string;
  stateChanges: unknown;
  nextBridge: string;
  intensity: unknown;
  climax: string;
  place: string;
  goal?: string; coreConflict?: string; startState?: string; settlement?: string; endState?: string;
}

interface SourceGoldenLine {
  readonly chapter: number;
  readonly role: string;
  readonly text: string;
}

interface SourceOpeningObservation {
  readonly chapter: number;
  readonly dimension: string;
  readonly finding: string;
  readonly evidence: string;
  readonly position?: number;
}

interface SourceWritingTechnique {
  readonly chapter: number;
  readonly dimension: string;
  readonly label: string;
  readonly evidence: string;
  readonly position?: number;
}

export async function readSemanticChapterCards(
  graph: AuditGraphPort,
  graphId: string,
  chapterNumbers: readonly number[],
  options: { readonly openingDetails?: boolean; readonly writingTechniques?: boolean; readonly allowMissing?: boolean; readonly allowPartial?: boolean } = {},
): Promise<ReadonlyMap<number, {
  readonly row: SourceChapterRow;
  readonly goldenLines: ReadonlyArray<SourceGoldenLine>;
  readonly openingObservations: ReadonlyArray<SourceOpeningObservation>;
  readonly techniques: ReadonlyArray<SourceWritingTechnique>;
}>> {
  const numbers = [...new Set(chapterNumbers)];
  if (numbers.length === 0) return new Map();
  const rows = await graph.executeRead<SourceChapterRow>(
    `MATCH (:Graph {graph_id:$graphId})-[:HAS_CHAPTER]->(c:Chapter)
     WHERE c.number IN $numbers
     RETURN c.number AS number, coalesce(c.title,'') AS title, coalesce(c.summary,'') AS summary,
            coalesce(c.hooks,[]) AS hooks, coalesce(c.hook_type,'') AS hookType,
            coalesce(c.events,[]) AS events,
            coalesce(c.foreshadow_planted,[]) AS planted, coalesce(c.foreshadow_paid,[]) AS paid,
            coalesce(c.rhythm,'') AS rhythm, coalesce(c.purpose,'') AS purpose,
            coalesce(c.state_changes,[]) AS stateChanges, coalesce(c.next_bridge,'') AS nextBridge,
            coalesce(c.emotion_intensity,0) AS intensity, coalesce(c.climax_level,'none') AS climax,
            coalesce(c.place,'') AS place, coalesce(c.goal,c.purpose,'') AS goal,
            coalesce(c.core_conflict,'') AS coreConflict,coalesce(c.start_state,'') AS startState,
            coalesce(c.settlement,c.payoff,'') AS settlement,coalesce(c.end_state,'') AS endState
     ORDER BY c.number`, { graphId, numbers });
  const byNumber = new Map(rows.map((row) => [num(row.number), row]));
  const missing = numbers.filter((number) => !byNumber.has(number));
  if (missing.length && !options.allowMissing && !options.allowPartial) throw new Error(`母本图谱 ${graphId} 缺少语义命中的章节卡：${missing.join("、")}`);
  if (missing.length && !options.allowPartial) return new Map();

  const earlyNumbers = options.openingDetails ? numbers.filter((number) => number >= 1 && number <= 3) : [];
  let goldenLinesByChapter = new Map<number, SourceGoldenLine[]>();
  let openingObservationsByChapter = new Map<number, SourceOpeningObservation[]>();
  if (earlyNumbers.length) {
    const [golden] = await graph.executeRead<{ report: unknown }>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_GOLDEN_THREE]->(t:GoldenThree)
       RETURN coalesce(t.report,'{}') AS report LIMIT 1`, { graphId });
    const report = jsonRecord(golden?.report);
    const selected = new Set(earlyNumbers);
    const lines: SourceGoldenLine[] = Array.isArray(report.goldenLines) ? report.goldenLines.flatMap((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return [];
      const line = value as Record<string, unknown>;
      const chapter = optionalNumber(line.chapter);
      const text = str(line.text);
      if (chapter === undefined || !selected.has(chapter) || !text) return [];
      return [{ chapter, role: str(line.role), text }];
    }) : [];
    for (const line of lines) goldenLinesByChapter.set(line.chapter, [...(goldenLinesByChapter.get(line.chapter) ?? []), line]);
    const observations: SourceOpeningObservation[] = openingReportRows(report).flatMap((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return [];
      const observation = value as Record<string, unknown>;
      const chapter = optionalNumber(observation.chapter);
      const dimension = str(observation.dimension);
      const finding = str(observation.finding);
      if (chapter === undefined || !selected.has(chapter) || !dimension || !finding) return [];
      const position = optionalNumber(observation.position);
      return [{ chapter, dimension, finding, evidence: str(observation.evidence), ...(position === undefined ? {} : { position }) }];
    });
    for (const observation of observations) openingObservationsByChapter.set(observation.chapter, [...(openingObservationsByChapter.get(observation.chapter) ?? []), observation]);
  }
  let techniquesByChapter = new Map<number, SourceWritingTechnique[]>();
  if (options.writingTechniques) {
    const techniqueRows = await graph.executeRead<{
      chapter: unknown; dimension: string; label: string; evidence: string; position: unknown;
    }>(
      `MATCH (g:Graph {graph_id:$graphId})-[:HAS_WRITING_OBSERVATION]->(o:WritingObservation)
       WHERE o.source_revision = g.writing_source_revision AND o.chapter IN $numbers
       RETURN o.chapter AS chapter, coalesce(o.dimension,'') AS dimension,
              coalesce(o.label_zh,o.label,'') AS label, coalesce(o.evidence,'') AS evidence,
              o.position AS position
       ORDER BY o.chapter, o.dimension, o.position`, { graphId, numbers });
    for (const row of techniqueRows) {
      const chapter = num(row.chapter);
      const dimension = str(row.dimension);
      const label = str(row.label);
      if (!numbers.includes(chapter) || !dimension || !label) continue;
      const position = optionalNumber(row.position);
      const technique = { chapter, dimension, label, evidence: str(row.evidence), ...(position === undefined ? {} : { position }) };
      techniquesByChapter.set(chapter, [...(techniquesByChapter.get(chapter) ?? []), technique]);
    }
  }
  return new Map(numbers.filter(number=>byNumber.has(number)).map((number) => [number, {
    row: byNumber.get(number)!,
    goldenLines: goldenLinesByChapter.get(number) ?? [],
    openingObservations: openingObservationsByChapter.get(number) ?? [],
    techniques: techniquesByChapter.get(number) ?? [],
  }]));
}

function renderSemanticChapterCard(
  sourceId: string,
  stage: SourceReferenceRequest["stage"],
  record: {
    readonly row: SourceChapterRow;
    readonly goldenLines: ReadonlyArray<SourceGoldenLine>;
    readonly openingObservations: ReadonlyArray<SourceOpeningObservation>;
    readonly techniques: ReadonlyArray<SourceWritingTechnique>;
  },
): string {
  const { row } = record;
  const number = num(row.number);
  const hooks = stringList(row.hooks);
  const events = stringList(row.events);
  const planted = stringList(row.planted);
  const paid = stringList(row.paid);
  const lines = [
    `- 【母本 ${sourceId} · 第${number}章${str(row.title) ? ` ${str(row.title)}` : ""}】`,
    str(row.summary) && `  摘要：${row.summary}`,
    stage === "volume" && str(row.purpose) && `  本章目的：${row.purpose}`,
    events.length && `  关键事件：${events.join("；")}`,
    hooks.length && `  章末钩子${str(row.hookType) ? `（${str(row.hookType)}）` : ""}：${hooks.join("；")}`,
    planted.length && `  埋下伏笔：${planted.join("；")}`,
    paid.length && `  回收伏笔：${paid.join("；")}`,
    stage === "chapter" && str(row.rhythm) && `  章节节奏：${row.rhythm}`,
    stage === "chapter" && str(row.purpose) && `  本章目的：${row.purpose}`,
    stage === "chapter" && stringList(row.stateChanges).length && `  状态变化：${stringList(row.stateChanges).join("；")}`,
    stage === "chapter" && str(row.nextBridge) && `  衔接下一章：${row.nextBridge}`,
    stage === "chapter" && num(row.intensity) > 0 && `  情绪强度：${num(row.intensity)}`,
    stage === "chapter" && str(row.climax) && str(row.climax) !== "none" && `  高潮级别：${row.climax}`,
    stage === "chapter" && str(row.place) && `  发生地点：${row.place}`,
    ...record.openingObservations.map((observation) => `  开篇技法：${observation.dimension}：${observation.finding}${observation.position ? `（第${observation.position}字）` : ""}`),
    ...(stage === "chapter" ? record.techniques.map((technique) => `  写法技法：${technique.dimension} · ${technique.label}${technique.position ? `（第${technique.position}字）` : ""}`) : []),
  ];
  return lines.filter((line): line is string => typeof line === "string" && Boolean(line)).join("\n");
}

/** 母本里与本书 [start, end] 同进度的循环（按两书总章数等比对齐），从 Graph 锚定查。 */
async function cyclesAtProgress(graph: AuditGraphPort, graphId: string, start: number, end: number, targetChapters: number): Promise<SourceCycleRow[]> {
  const [total] = await graph.executeRead<{ n: unknown }>(
    `MATCH (:Graph {graph_id:$graphId})-[:HAS_CHAPTER]->(c:Chapter) RETURN max(c.number) AS n`, { graphId });
  const sourceTotal = num(total?.n);
  if (!sourceTotal) return [];
  const ratio = sourceTotal / Math.max(1, targetChapters);
  const from = Math.max(1, Math.floor((start - 1) * ratio) + 1);
  const to = Math.max(from, Math.round(end * ratio));
  const fields = `coalesce(c.title,'') AS title, coalesce(c.summary,c.reason,'') AS summary,
         coalesce(c.goal,'') AS goal, coalesce(c.core_conflict,'') AS coreConflict,
         coalesce(c.start_state,'') AS startState, coalesce(c.escalations,c.pressure,'') AS escalations,
         coalesce(c.midpoint_reversal,c.reversal,'') AS midpointReversal, coalesce(c.climax,'') AS climax,
         coalesce(c.settlement,c.payoff,'') AS settlement, coalesce(c.end_state,'') AS endState,
         coalesce(c.next_hook,'') AS nextHook,
         coalesce(c.chapter_start, c.chapterStart) AS start, coalesce(c.chapter_end, c.chapterEnd) AS end`;
  const rows = await graph.executeRead<SourceCycleRow>(
    `MATCH (:Graph {graph_id:$graphId})-[:HAS_CYCLE]->(c:Cycle) WHERE coalesce(c.current,true)
       AND coalesce(c.chapter_end, c.chapterEnd) >= $from AND coalesce(c.chapter_start, c.chapterStart) <= $to
     RETURN ${fields} ORDER BY start`, { graphId, from, to });
  if (rows.length === 0) {
    // 这一段母本没有循环记录：取离它最近的一个，给模型一个节奏参照。
    return graph.executeRead<SourceCycleRow>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_CYCLE]->(c:Cycle) WHERE coalesce(c.current,true)
       WITH c, abs(coalesce(c.chapter_start, c.chapterStart, 0) - $from) AS distance
       RETURN ${fields} ORDER BY distance LIMIT 1`, { graphId, from });
  }
  return rows;
}

function renderCycle(c: SourceCycleRow): string {
  return [
    `- 【${c.title || "循环"}】母本第${num(c.start)}–${num(c.end)}章`,
    c.summary && `  摘要：${c.summary}`,
    c.goal && `  目标：${c.goal}`,
    c.coreConflict && `  核心冲突：${c.coreConflict}`,
    c.startState && `  起始状态：${c.startState}`,
    c.escalations && `  升级过程：${c.escalations}`,
    c.midpointReversal && `  中点反转：${c.midpointReversal}`,
    c.climax && `  高潮：${c.climax}`,
    c.settlement && `  结算：${c.settlement}`,
    c.endState && `  结束状态：${c.endState}`,
    c.nextHook && `  下一段钩子：${c.nextHook}`,
  ].filter(Boolean).join("\n");
}

/**
 * 写书流水线的母本素材（卷与循环 / 章节细纲 / 正文）。
 * 每本母本：同进度的循环（图谱）+ 与本卷目标 / 本章目录相关的章节卡（混合检索）。
 */
export async function renderSourceReference(request: SourceReferenceRequest): Promise<string> {
  const skillIds = request.templateIds.filter((id) => id.startsWith("novel-source-"));
  if (skillIds.length === 0) return "";
  if (!graphGetter) throw new Error("母本素材需要图谱查询（SKOOB_NEO4J_*）。");
  const graph = await graphGetter();
  const mode = request.templateIds.map((id) => getModeSkill(id)).find(Boolean);
  const out: string[] = [
    "# 母本素材（按母本 Skill 现查）",
    mode ? `## 当前创作模式\n${mode}` : "母本是本书的世界观、修炼体系、战斗规则与风格基准；按已确认保留/改造清单创作新剧情，未指定的体系不另造；母本原句不照搬。",
  ];
  const direction = request.direction?.trim() ?? "";
  if (direction) out.push("", "## 作者的二创方向（以此为准）", direction);
  const renderOne = async (skillId: string) => {
    request.signal?.throwIfAborted();
    const lines: string[] = [];
    const { skill, locator } = await novelSkillService().locate(skillId);
    const title = skill.name.replace(/\s*Skill$/u, "");
    const [facts] = await graph.executeRead<Record<string, unknown>>(GRAPH_BOOK_FACTS_CYPHER, { graphId: locator.graphId });
    if (!facts) throw new Error(`母本 ${locator.id} 的书级事实读取为空，请重试当前写书步骤。`);
    lines.push(renderNovelSourceFacts({
      skillId, title, graphId: locator.graphId, worldview: worldviewFromGraphFacts(facts),
      style: styleFromGraphFacts({ ...facts, firstHook: "{}" }), outlines: [], majors: [],
    }));
    // 循环与语义章节卡各自查询；单路失败会在上下文中明示，双路失败则重试当前阶段。
    const [cycleResult, hitResult] = await Promise.allSettled([
      cyclesAtProgress(graph, locator.graphId, request.chapterStart, request.chapterEnd, request.targetChapters),
      novelSkillService().queryIndex({ skillId, query: request.query, limit: request.stage === "volume" ? 5 : 3 }),
    ]);
    for (const [label, result] of [["同进度循环", cycleResult], ["相关章节", hitResult]] as const) {
      if (result.status === "rejected") console.warn(`[source-reference] ${skillId} ${label}没取到：${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
    }
    if (cycleResult.status === "rejected" && hitResult.status === "rejected") {
      throw new Error(`母本 ${locator.id} 的同进度循环和语义章节检索都失败，请重试当前写书步骤。`);
    }
    const cycles = cycleResult.status === "fulfilled" ? cycleResult.value : [];
    const hits = hitResult.status === "fulfilled" ? hitResult.value : null;
    if (!cycles.length && !hits?.results.length) {
      throw new Error(`母本 ${locator.id} 的当前阶段素材为空，请重试当前写书步骤。`);
    }
    lines.push("", `## 《${title}》 [source:${locator.kind}:${locator.id}; skill:${skillId}; graph:${locator.graphId}]`);
    if (cycleResult.status === "rejected") lines.push(`（同进度循环本次读取失败：${cycleResult.reason instanceof Error ? cycleResult.reason.message : String(cycleResult.reason)}）`);
    if (!hits) lines.push(`（语义章节检索本次读取失败：${hitResult.status === "rejected" ? hitResult.reason instanceof Error ? hitResult.reason.message : String(hitResult.reason) : "未知错误"}）`);
    if (cycles.length) {
      lines.push(request.stage === "volume"
        ? `### 同进度的循环（本书第${request.chapterStart}–${request.chapterEnd}章 ↔ 母本对应段落）`
        : `### 同进度的循环（本书第${request.chapterStart}章 ↔ 母本对应段落）`, ...cycles.map(renderCycle));
    }
    if (hits?.results.length) {
      const missingNumbers = hits.results.filter((hit) => hit.chapterStart === null);
      if (missingNumbers.length) throw new Error(`母本 ${locator.id} 的语义命中缺少真实章节号，不能完整读取章节卡。`);
      const cards = await readSemanticChapterCards(
        graph,
        locator.graphId,
        hits.results.map((hit) => hit.chapterStart!),
        { writingTechniques: request.stage === "chapter" },
      );
      lines.push("### 与当前创作阶段相关的母本章节卡（语义命中；只读拆书卡，不读取正文）");
      for (const hit of hits.results) {
        if (!cycles.some(cycle => hit.chapterStart! >= num(cycle.start) && hit.chapterStart! <= num(cycle.end))) {
          lines.push("跨阶段技法参考：仅参考冲突组织、节奏、伏笔和写法；其中人物状态、境界、后期事件不得直接当成本章已发生的事实，按已确认二创范围改造。");
        }
        lines.push(renderSemanticChapterCard(locator.id, request.stage, cards.get(hit.chapterStart!)!));
      }
    } else if (hits?.note) {
      lines.push(`### 与此相关的母本章节\n${hits.note}`);
    }
    // 实体档案按需到场：复用按图谱短时缓存的候选名单，避免每章全扫整本母本图谱。
    try {
      const candidates = await nameCandidates(graph, locator.graphId);
      const matched = rankNames(request.query, candidates)
        .filter(match => match.score >= ACCEPT_SCORE && match.candidate.id.startsWith("entity:"))
        .slice(0, 3);
      const assets = (await Promise.all(matched.map(match => assetOf(graph, locator.graphId, match.candidate))))
        .filter((asset): asset is NonNullable<typeof asset> => asset !== null);
      if (assets.length) {
        lines.push("", "### 本章涉及的母本实体档案（按已确认二创范围参照或改造；改写卡按 prototype 关联母本原型）");
        for (const asset of assets) {
          const record = asset.record as Record<string, unknown>;
          const summary = str(record.summary) || str(record.persona) || str(record.bio) || JSON.stringify(record).slice(0, 360);
          lines.push(`- ${asset.kind}·${asset.name}：${summary.replace(/\s+/gu, " ").slice(0, 360)}`);
        }
      }
    } catch (error) {
      console.warn(`[source-reference] ${skillId} 实体档案没取到：${error instanceof Error ? error.message : String(error)}`);
    }
    const reference = request.stage === "chapter" && hits?.results.length
      ? {
        mother: { graphId: locator.graphId, title, skillId },
        chapters: [...new Set(hits.results.map(hit => hit.chapterStart!))].sort((a, b) => a - b),
      }
      : undefined;
    return { lines, reference };
  };
  const renderedBlocks = await Promise.all(skillIds.map(renderOne));
  request.signal?.throwIfAborted();
  // One write per chapter. Keep the last selected source in the existing v1 fields.
  const sources = renderedBlocks.flatMap(({ reference }) => reference ? [reference] : []);
  const lastSource = sources.at(-1);
  if (request.bookId && lastSource) {
    const record = {
      version: "source-refs-v1",
      chapter: request.chapterStart,
      ...lastSource,
      ...(sources.length > 1 ? { sources } : {}),
      queried: request.query.slice(0, 200),
      at: new Date().toISOString(),
    };
    const refPath = `story/runtime/chapter-${String(request.chapterStart).padStart(4, "0")}.source-refs.json`;
    await getBookPersistence().putFile(request.bookId, refPath, `${JSON.stringify(record, null, 2)}\n`)
      .catch((error: unknown) =>
        console.warn(`[source-refs] ${request.bookId} 第${request.chapterStart}章参考记录落盘失败：${error instanceof Error ? error.message : String(error)}`));
  }
  for (const { lines } of renderedBlocks) out.push(...lines);
  return out.join("\n");
}

function parseStoredRealmLadders(raw: unknown): BookRealmLadders | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = BookRealmLaddersSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** 母本的境界天梯（同人 / 续作建书时继承）。 */
export async function readNovelSourceRealmLadders(skillId: string): Promise<BookRealmLadders | null> {
  if (!graphGetter) return null;
  const { locator } = await novelSkillService().locate(skillId);
  const graph = await graphGetter();
  const rows = await graph.executeRead<Record<string, unknown>>(
    `MATCH (g:Graph {graph_id:$graphId}) RETURN coalesce(g.realm_ladder,'') AS realmLadder LIMIT 1`, { graphId: locator.graphId });
  return parseStoredRealmLadders(rows[0]?.realmLadder);
}
