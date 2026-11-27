import { createHash } from "node:crypto";
import { TianwangNovelIndexSchema, TianwangNovelIndexStore, type TianwangIndexIO } from "@skoob/tianwang";
import type {
  TianwangNovelIndex,
  TianwangNovelIndexChapter,
} from "@skoob/engine-contracts";

export interface NovelSourceRef { kind: "source" | "book"; id: string }
export interface NovelSourceLocator {
  version: 1; kind: "source" | "book"; id: string; indexRevision: string; graphId: string;
  rag: { chapters: string; structure?: string; agents?: string; opening?: string };
  chapterIndex: string; chapterRoot: string; original?: string; canonical?: string; skill?: string; referenceOnly?: true;
}
export interface NovelSkillDescription {
  id: string; name: string; indexRevision: string; graphId: string;
  queryScope: { maxResultsPerCall: number; maxEvidenceCharactersPerCall: number };
}
export interface NovelKnowledgeAdapters<S extends NovelSkillDescription> {
  parseSkill(raw: unknown): S;
  sourceRef(skill: S): NovelSourceRef;
  chapterObjectKey(locator: NovelSourceLocator, path: string): string;
}


/**
 * 小说 Skill 的查询端：图谱查询端口。
 *
 * 全部从 `(:Graph {graph_id})` 锚定出发，不做全库扫描。实现在 studio（连 Neo4j）。
 */
export interface NovelGraphPort {
  /**
   * 按名字找一个资产（人物、势力、设定、循环、大纲），返回它在图谱里的完整档案。
   * 名字容错：原名 / 别名 / 拼音 / 字形 / 语义近似都算；够像就直接给，不够像给候选。
   */
  readAsset(graphId: string, name: string): Promise<NovelGraphLookup<NovelGraphAsset>>;
  /** 一个节点和它在图谱里直接相连的关系（名字容错同上）。 */
  explore(graphId: string, name: string): Promise<NovelGraphLookup<NovelGraphNeighborhood>>;
  /** 章节卡（拆书时逐章写的摘要、事件、钩子）。 */
  chapterCards(graphId: string, chapterNumbers: ReadonlyArray<number>): Promise<ReadonlyMap<number, { readonly title: string; readonly summary: string }>>;
  searchReferenceChapters?(graphId: string, query: string, limit: number): Promise<ReadonlyArray<{
    chapterNumber: number; title: string; summary: string;
  }>>;
}

/** 名字不是原样对上时，说明是怎么匹配到的。 */
export interface NovelNameMatch {
  readonly query: string;
  readonly matched: string;
  readonly by: string;
  readonly score: number;
}

export type NovelGraphLookup<T> =
  | { readonly found: T; readonly match?: NovelNameMatch }
  | { readonly found: null; readonly suggestions: ReadonlyArray<{ readonly name: string; readonly kind: string }> };

export interface NovelGraphAsset {
  readonly kind: string;
  readonly name: string;
  readonly record: Readonly<Record<string, unknown>>;
}

export interface NovelGraphNeighborhood {
  readonly node: NovelGraphAsset;
  readonly neighbors: ReadonlyArray<{ readonly name: string; readonly kind: string; readonly relation: string; readonly direction: "outgoing" | "incoming"; readonly evidence: ReadonlyArray<string> }>;
}

/**
 * 小说 Skill 的查询端：按链接到原处取数据的端口。
 *
 * core 不认识 PG 与对象存储（把 pg / aws-sdk 拉进每个 import 本包的地方不划算），
 * 全部由 studio 注入。全进程只装配一次，聊天工具、写书流水线、云 API 共用。
 */
export interface NovelSourcePort {
  /** skill 本体（库里的 novel-skill.json）。 */
  readSkillFile(skillId: string): Promise<string | null>;
  /** 书记录上的索引目录。 */
  readLocator(ref: NovelSourceRef): Promise<NovelSourceLocator | null>;
  /** 按目录里的对象键读文本；不存在返回 null。 */
  readObject(key: string): Promise<string | null>;
  /** 混合检索（向量 + 全文 + 重排）一个检索集合；键来自索引目录。 */
  searchRag?(collectionKey: string, query: string, limit: number): Promise<ReadonlyArray<NovelRagHit>>;
  readonly graph?: NovelGraphPort;
}

export interface NovelRagHit {
  readonly id: string;
  readonly score: number;
  readonly title: string;
  readonly text: string;
  /** 章节条目的真实章号；非章节条目为 null。 */
  readonly chapterNumber: number | null;
}

interface LoadedNovelSkill<S extends NovelSkillDescription> {
  readonly skill: S;
  readonly locator: NovelSourceLocator;
  readonly store: TianwangNovelIndexStore;
  readonly index: TianwangNovelIndex;
}

/** 母本只读：索引目录只提供读，写一律拒绝。 */
function locatedIndexIO(port: NovelSourcePort, locator: NovelSourceLocator, chapterObjectKey: (locator: NovelSourceLocator, path: string) => string): TianwangIndexIO {
  return {
    async readIndex() {
      const raw = await port.readObject(locator.chapterIndex);
      if (raw === null) throw new Error(`《${locator.id}》的章节索引不在对象存储里：${locator.chapterIndex}`);
      return raw;
    },
    async writeIndex() {
      throw new Error(`《${locator.id}》的章节索引只读，不能经 Skill 改写。`);
    },
    async readSource(relPath) {
      const key = chapterObjectKey(locator, relPath);
      const raw = await port.readObject(key);
      if (raw === null) throw new Error(`《${locator.id}》的章节原文不在对象存储里：${key}`);
      return raw;
    },
  };
}

export class NovelKnowledge<S extends NovelSkillDescription> {
  private readonly port: NovelSourcePort;

  constructor(options: { readonly port: NovelSourcePort }, private readonly adapters: NovelKnowledgeAdapters<S>) {
    this.port = options.port;
  }

  async queryIndex(input: { readonly skillId: string; readonly query: string; readonly limit: number }) {
    const publication = await this.loadLocator(input.skillId);
    const { skill, locator } = publication;
    const limit = clampLimit(input.limit, skill.queryScope.maxResultsPerCall);
    if (locator.referenceOnly) {
      const graph = this.requireGraph();
      if (!graph.searchReferenceChapters) throw new Error("贡献母本章节检索未配置。");
      const matches = await graph.searchReferenceChapters(locator.graphId, input.query, limit);
      return {
        skillId: skill.id, searchMode: "reference-chapters", searchedDepth: 1,
        ...(!matches.length ? { note: "本次未命中贡献母本的章节卡，可更换关键词或按章号读取。" } : {}),
        results: matches.map(card => ({
          nodeId: `chapter-${card.chapterNumber}`, title: card.title, summary: card.summary,
          chapterStart: card.chapterNumber, chapterEnd: card.chapterNumber,
          reason: "已公开的母本章节卡", citations: [],
        })),
      };
    }
    const { index } = await this.load(publication);
    if (!this.port.searchRag) throw new Error("小说检索未配置（需要 SKOOB_NEO4J_*）。");
    // 检索拆书时入库的章节卡集合（键在索引目录里），命中按章号回到章节索引拿原文位置。
    const hits = await this.port.searchRag(locator.rag.chapters, input.query, limit * 2);
    const chapterByNumber = new Map(index.chapters.map((chapter) => [chapter.chapterNumber, chapter]));
    const seen = new Set<number>();
    const matched = hits.flatMap((hit) => {
      const chapter = hit.chapterNumber === null ? undefined : chapterByNumber.get(hit.chapterNumber);
      if (!chapter || seen.has(chapter.chapterNumber)) return [];
      seen.add(chapter.chapterNumber);
      return [{ hit, chapter }];
    }).slice(0, limit);
    // 章节摘要以图谱里拆书写的章节卡为准；索引里只有位置与校验值。
    const cards = this.port.graph
      ? await this.port.graph.chapterCards(locator.graphId, matched.map(({ chapter }) => chapter.chapterNumber))
      : new Map<number, { title: string; summary: string }>();
    return {
      skillId: skill.id,
      searchMode: "hybrid",
      searchedDepth: 1,
      // 母本只是参考：没查到就如实说没查到，检索本身是正常的。
      ...(matched.length === 0 ? {
        note: `检索正常完成，这次没有找到与「${input.query}」相关的母本章节。可以换个说法或更短的关键词再查，`
          + "或者用 read_novel_asset 按人物、势力、功法、设定的名字直接查。",
      } : {}),
      results: matched.map(({ hit, chapter }) => {
        const card = cards.get(chapter.chapterNumber);
        return {
          nodeId: chapter.id,
          title: card?.title || chapter.title,
          summary: card?.summary || hit.text,
          chapterStart: chapter.chapterNumber,
          chapterEnd: chapter.chapterNumber,
          reason: `hybrid retrieval (vector + fulltext + rerank), score ${hit.score.toFixed(3)}`,
          citations: [citation(chapter)],
        };
      }),
    };
  }

  async readAsset(input: { readonly skillId: string; readonly assetId: string }) {
    const { skill, locator } = await this.locate(input.skillId);
    const lookup = await this.requireGraph().readAsset(locator.graphId, input.assetId);
    if (lookup.found === null) return { skillId: skill.id, ...notFound(skill, input.assetId, lookup.suggestions) };
    return { skillId: skill.id, found: true, asset: lookup.found, ...matchNote(lookup.match) };
  }

  async readEvidence(input: { readonly skillId: string; readonly nodeId: string; readonly offset?: number; readonly maxCharacters?: number }) {
    const publication = await this.loadLocator(input.skillId);
    if (publication.locator.referenceOnly) {
      return { skillId: publication.skill.id, found: false as const, message: "此贡献模板提供拆书资产，未附带原文。" };
    }
    const { skill, store, index } = await this.load(publication);
    const maxCharacters = clampLimit(input.maxCharacters ?? 2_000, skill.queryScope.maxEvidenceCharactersPerCall);
    // 章节编号容错：chapter-12 / 12 / 第12章 都认。
    const number = Number(/(\d+)/u.exec(input.nodeId)?.[1] ?? NaN);
    const node = index.chapters.find((candidate) => candidate.id === input.nodeId)
      ?? index.chapters.find((candidate) => candidate.chapterNumber === number);
    if (!node || !node.sourcePath) {
      const last = index.chapters[index.chapters.length - 1]?.chapterNumber ?? 0;
      return {
        skillId: skill.id,
        found: false as const,
        message: `母本里没有「${input.nodeId}」这一章（共 ${last} 章，编号写成 chapter-章号）。可以先用 query_novel_index 查到章节再取原文。`,
      };
    }
    const source = await store.readSource(node.sourcePath);
    const text = source.slice(node.startOffset, node.endOffset);
    if (digest(text) !== node.contentSha256) throw new Error(`Tianwang novel Skill evidence ${node.id} digest drifted.`);
    const offset = normalizeOffset(input.offset, text.length);
    const page = text.slice(offset, offset + maxCharacters);
    const nextOffset = offset + page.length;
    const hasMore = nextOffset < text.length;
    return {
      skillId: skill.id,
      found: true as const,
      text: page,
      offset,
      totalCharacters: text.length,
      hasMore,
      nextOffset: hasMore ? nextOffset : null,
      citation: {
        ...citation(node),
        pageStartOffset: node.startOffset + offset,
        pageEndOffset: node.startOffset + nextOffset,
      },
    };
  }

  async exploreGraph(input: { readonly skillId: string; readonly nodeId: string }) {
    const { skill, locator } = await this.locate(input.skillId);
    const lookup = await this.requireGraph().explore(locator.graphId, input.nodeId);
    if (lookup.found === null) return { skillId: skill.id, ...notFound(skill, input.nodeId, lookup.suggestions) };
    return { skillId: skill.id, found: true, ...lookup.found, ...matchNote(lookup.match) };
  }

  async readSkill(skillId: string): Promise<S> {
    return (await this.locate(skillId)).skill;
  }

  /** Resolve the selected publication and its locator; graph-only reads need no original text index. */
  async locate(skillId: string): Promise<{ readonly skill: S; readonly locator: NovelSourceLocator }> {
    return this.loadLocator(skillId);
  }

  private requireGraph(): NovelGraphPort {
    if (!this.port.graph) throw new Error("小说图谱查询未配置（需要 SKOOB_NEO4J_*）。");
    return this.port.graph;
  }

  private async loadLocator(skillId: string): Promise<{ skill: S; locator: NovelSourceLocator }> {
    const safeSkillId = safeId(skillId);
    const raw = await this.port.readSkillFile(safeSkillId);
    if (raw === null) throw new Error(`小说 Skill ${safeSkillId} 不存在。`);
    const skill = this.adapters.parseSkill(JSON.parse(raw));
    if (skill.id !== safeSkillId) throw new Error(`小说 Skill ${safeSkillId} 的内容与编号不一致。`);
    const ref = this.adapters.sourceRef(skill);
    const locator = await this.port.readLocator(ref);
    if (!locator) throw new Error(`《${skill.name.replace(/\s*Skill$/u, "")}》的书记录上还没有索引目录（${ref.kind}:${ref.id}）。`);
    if (locator.indexRevision !== skill.indexRevision || locator.graphId !== skill.graphId) {
      throw new Error(`小说 Skill ${skill.id} 与书记录上的索引目录版本不一致，请重新发布。`);
    }
    return { skill, locator };
  }

  /** Original-evidence reads validate the chapter index only when it is actually needed. */
  private async load({ skill, locator }: { skill: S; locator: NovelSourceLocator }): Promise<LoadedNovelSkill<S>> {
    const io = locatedIndexIO(this.port, locator, this.adapters.chapterObjectKey);
    const store = new TianwangNovelIndexStore(locator.chapterRoot, io);
    const index = TianwangNovelIndexSchema.parse(await store.load());
    if (index.sourceRevision !== locator.indexRevision) {
      throw new Error(`小说 Skill ${skill.id} 的章节索引已漂移（索引 ${index.bookId}@${index.sourceRevision.slice(0, 12)}）。`);
    }
    return { skill, locator, store, index };
  }
}

function citation(node: TianwangNovelIndexChapter) {
  return { nodeId: node.id, sourcePath: node.sourcePath, startOffset: node.startOffset, endOffset: node.endOffset, contentSha256: node.contentSha256 };
}

function safeId(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(normalized)) throw new Error(`Tianwang novel Skill id is invalid: ${value}`);
  return normalized;
}

/** 条数 / 字数超出上限就按上限给，不报错。 */
function clampLimit(value: number, maximum: number): number {
  const n = Number.isFinite(value) ? Math.floor(value) : maximum;
  return Math.min(maximum, Math.max(1, n));
}

/** Page offsets are relative to the indexed node and are clamped to its end. */
function normalizeOffset(value: number | undefined, totalCharacters: number): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.min(totalCharacters, Math.max(0, Math.floor(value)));
}

function notFound(skill: NovelSkillDescription, query: string, suggestions: ReadonlyArray<{ readonly name: string; readonly kind: string }>) {
  const title = skill.name.replace(/\s*Skill$/u, "");
  return {
    found: false as const,
    message: suggestions.length
      ? `《${title}》里没找到叫「${query}」的（查询正常）。最接近的是：${suggestions.map((s) => `${s.name}（${s.kind}）`).join("、")}。可以用这些名字再查，拿不准就问用户指的是哪个。`
      : `《${title}》里没找到叫「${query}」的，也没有相近的名字（查询正常）。可以用 query_novel_index 按描述搜原文。`,
    suggestions,
  };
}

function matchNote(match: NovelNameMatch | undefined) {
  return match ? { match, note: `「${match.query}」按${match.by}匹配到「${match.matched}」。` } : {};
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
