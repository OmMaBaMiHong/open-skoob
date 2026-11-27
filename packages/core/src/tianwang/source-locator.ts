/**
 * 书的索引目录（locator）—— 找到一本书全部数据的入口。
 *
 * 只存链接：对象存储键、图谱 graph_id、检索集合键、Skill slug、索引修订号。
 * 不存摘要、不存正文、不存任何数据副本——数据以原处为准，按链接现查。
 *
 * 它跟着书的记录走：拆书母本记在 `tianwang_source.locator`，写成的书记在
 * `book.locator`。Skill 只写「指向哪条记录」（`locator: {kind, id}`）。
 */
import { z } from "zod";
import { assertSafeRelativePath } from "../utils/chapter-file.js";

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);

export const NovelSourceKindSchema = z.enum(["source", "book"]);
export type NovelSourceKind = z.infer<typeof NovelSourceKindSchema>;

/** Skill 里的指针：记录类型 + 记录 id。 */
export const NovelSourceRefSchema = z.object({
  kind: NovelSourceKindSchema,
  id: z.string().min(1),
}).strict();
export type NovelSourceRef = z.infer<typeof NovelSourceRefSchema>;

export const NovelSourceLocatorSchema = z.object({
  version: z.literal(1),
  kind: NovelSourceKindSchema,
  /** tianwang_source.source_id / book.slug */
  id: z.string().min(1),
  /** 章节索引的修订号：Skill、索引、检索块三者必须对得上。 */
  indexRevision: Sha256Schema,
  /** Neo4j：`(:Graph {graph_id})` 下的人物 / 设定 / 循环 / 大纲 / 章节 / 关系。 */
  graphId: z.string().min(1),
  /**
   * Neo4j 检索集合（向量 + 全文）的键。拆书边拆边入四个集合：开篇 / 章节卡 / 结构 / 专家；
   * 写成的书只有章节块（键就是书号）。
   */
  rag: z.object({
    chapters: z.string().min(1),
    structure: z.string().min(1).optional(),
    agents: z.string().min(1).optional(),
    opening: z.string().min(1).optional(),
  }).strict(),
  /** 对象存储：章节索引（章号 → 原文键 + 偏移 + 校验值）。 */
  chapterIndex: z.string().min(1),
  /** 对象存储：索引里各章 `sourcePath` 的根前缀。 */
  chapterRoot: z.string().min(1),
  /** 对象存储：上传原件、归一全文（仅拆书母本有）。 */
  original: z.string().min(1).optional(),
  canonical: z.string().min(1).optional(),
  /** 发布的 Skill（asset.slug）。 */
  skill: z.string().min(1).optional(),
  /** 已发布的拆书资产快照只提供章节卡，不带原文。 */
  referenceOnly: z.literal(true).optional(),
}).strict();
export type NovelSourceLocator = z.infer<typeof NovelSourceLocatorSchema>;

const INDEX_REL = "story/index/tianwang-index.v2.json";

/** 拆书入检索的四个集合——全仓唯一的命名规则（拆书写入、知识库问答、索引目录都用它）。 */
export function sourceRagCollections(graphId: string) {
  return {
    opening: `book:${graphId}:opening`,
    chapters: `book:${graphId}:chapters`,
    structure: `book:${graphId}:structure`,
    agents: `book:${graphId}:agents`,
  } as const;
}

function assertKeySegment(value: string, label: string): void {
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}$/u.test(value)) throw new Error(`${label}不合法: ${value}`);
}

/** 拆书母本的目录。对象布局见 db/tianwang-source-store.ts。 */
export function buildSourceLocator(input: {
  readonly sourceId: string;
  readonly indexRevision: string;
  readonly graphId: string;
  readonly originalFileName?: string;
  readonly skill?: string;
}): NovelSourceLocator {
  assertKeySegment(input.sourceId, "母本 id");
  const root = `tianwang/sources/${input.sourceId}/`;
  return NovelSourceLocatorSchema.parse({
    version: 1,
    kind: "source",
    id: input.sourceId,
    indexRevision: input.indexRevision,
    graphId: input.graphId,
    rag: sourceRagCollections(input.graphId),
    chapterIndex: `${root}analysis-book/${INDEX_REL}`,
    chapterRoot: `${root}analysis-book/`,
    ...(input.originalFileName ? { original: `${root}original/${input.originalFileName}` } : {}),
    canonical: `${root}canonical/source.txt`,
    ...(input.skill ? { skill: input.skill } : {}),
  });
}

/** 写成的书的目录。书稿在对象存储 `books/<id>/`。 */
export function buildBookLocator(input: {
  readonly bookId: string;
  readonly indexRevision: string;
  readonly graphId: string;
  readonly skill?: string;
}): NovelSourceLocator {
  assertKeySegment(input.bookId, "书号");
  const root = `books/${input.bookId}/`;
  return NovelSourceLocatorSchema.parse({
    version: 1,
    kind: "book",
    id: input.bookId,
    indexRevision: input.indexRevision,
    graphId: input.graphId,
    // 写成的书按章入检索，块上的 bookId 就是书号。
    rag: { chapters: input.bookId },
    chapterIndex: `${root}${INDEX_REL}`,
    chapterRoot: root,
    ...(input.skill ? { skill: input.skill } : {}),
  });
}

/** 索引里的章节相对路径 → 对象存储键。拒绝跳出根前缀的写法。 */
export function chapterObjectKey(locator: NovelSourceLocator, sourcePath: string): string {
  assertSafeRelativePath(sourcePath, "章节路径");
  return `${locator.chapterRoot}${sourcePath}`;
}
