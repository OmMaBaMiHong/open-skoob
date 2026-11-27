import { randomUUID } from "node:crypto";
import neo4j, { type Driver, type EagerResult, type Node } from "neo4j-driver";
import { agentKindAliases, normalizeAgentClassification, normalizeAgentKind } from "@skoob/engine-contracts";
import { TIANWANG_EMBEDDING_DIMENSIONS } from "./embeddings.js";

export const TIANWANG_CHUNK_VECTOR_INDEX = "tianwang_chunk_embedding";
export const TIANWANG_CHUNK_FULLTEXT_INDEX = "tianwang_chunk_fulltext";

export interface TianwangChunkInput {
  readonly id: string;
  readonly chapterNumber: number;
  readonly chunkIndex: number;
  readonly title: string;
  readonly text: string;
  readonly chapterSha256: string;
  readonly embedding: ReadonlyArray<number>;
  readonly embeddingFingerprint?: string;
  readonly embeddingPending?: boolean;
  /** Retained with vectors so a failed graph link can be retried without NER. */
  readonly graphEntityNames?: ReadonlyArray<string>;
  readonly graphEntityTypes?: ReadonlyArray<string>;
  // P0-7:设定资产 chunk 扩展(角色/势力/地图/功法卡入库可检索)。
  readonly kind?: "chapter" | "asset";
  readonly assetType?: string;
  readonly summary?: string;
  readonly filePath?: string;
  readonly nodeUuid?: string;
  // 分类标签(灵感/画像集合按标签过滤检索):设定类别(entityKind)/画像定位(agentType)/流派(genre)。
  readonly entityKind?: string;
  readonly agentType?: string;
  readonly genre?: string;
}

export interface TianwangScoredChunk {
  readonly id: string;
  readonly chapterNumber: number;
  readonly chunkIndex: number;
  readonly title: string;
  readonly text: string;
  readonly chapterSha256: string;
  readonly score: number;
  readonly kind?: "chapter" | "asset";
  readonly assetType?: string;
  readonly summary?: string;
  readonly filePath?: string;
  readonly nodeUuid?: string;
}

// Type alias (not interface) so the record entries stay assignable to the
// driver's RecordShape constraint; interfaces lack implicit index signatures.
type ChunkRecordEntries = {
  readonly node: Node;
  readonly score: number;
};

const FULLTEXT_SPECIALS = /[+\-=&|><!(){}[\]^"~*?:\\/]/gu;
const BOOK_TERM_SEGMENTER = new Intl.Segmenter("zh", { granularity: "word" });

function classificationFilters(filters: Readonly<{ entityKind?: string; agentType?: string; genre?: string }>) {
  const aliases = agentKindAliases(filters.entityKind ?? "");
  const legacyRole = normalizeAgentClassification({ kind: filters.entityKind, agentType: filters.entityKind }).agentType;
  return {
    ...filters,
    entityKind: normalizeAgentKind(filters.entityKind ?? ""),
    entityKindAliases: aliases,
    // 只在实体类别和修正后的身份均匹配时兼容旧误填，不能把所有地点都当作指定剧情身份。
    agentTypeAliases: filters.agentType === legacyRole ? aliases : [],
  };
}

export class TianwangChunkStore {
  private readonly driver: Driver;
  private readonly database?: string;

  constructor(options: { readonly driver: Driver; readonly database?: string }) {
    this.driver = options.driver;
    this.database = options.database;
  }

  async ensureSchema(dimensions: number = TIANWANG_EMBEDDING_DIMENSIONS): Promise<void> {
    await this.driver.executeQuery(
      "CREATE CONSTRAINT tianwang_chunk_id IF NOT EXISTS FOR (c:TianwangChunk) REQUIRE c.id IS UNIQUE",
      {}, this.routing(),
    );
    // 向量索引已存在但维度与当前 embedder 不一致时,旧索引无法服务查询,
    // 必须先 drop 再按当前维度重建,否则 vectorSearch 会报 dimensionality mismatch。
    const existing = await this.driver.executeQuery(
      "SHOW VECTOR INDEXES YIELD name, options WHERE name = $name RETURN options",
      { name: TIANWANG_CHUNK_VECTOR_INDEX },
      this.routing(),
    );
    const existingOptions = existing.records[0]?.get("options") as {
      readonly indexConfig?: { readonly "vector.dimensions"?: unknown };
    } | undefined;
    const rawDimensions = existingOptions?.indexConfig?.["vector.dimensions"];
    const existingDimensions = neo4j.isInt(rawDimensions) ? rawDimensions.toNumber() : rawDimensions;
    if (existingDimensions !== undefined && existingDimensions !== dimensions) {
      await this.driver.executeQuery(
        `DROP INDEX ${TIANWANG_CHUNK_VECTOR_INDEX}`,
        {},
        this.routing(),
      );
    }
    await this.driver.executeQuery(
      `CREATE VECTOR INDEX ${TIANWANG_CHUNK_VECTOR_INDEX} IF NOT EXISTS
       FOR (c:TianwangChunk) ON (c.embedding)
       OPTIONS {indexConfig: {\`vector.dimensions\`: ${dimensions}, \`vector.similarity_function\`: 'cosine'}}`,
      {}, this.routing(),
    );
    await this.driver.executeQuery(
      `CREATE FULLTEXT INDEX ${TIANWANG_CHUNK_FULLTEXT_INDEX} IF NOT EXISTS
       FOR (c:TianwangChunk) ON EACH [c.text, c.title]
       OPTIONS {indexConfig: {\`fulltext.analyzer\`: 'cjk'}}`,
      {}, this.routing(),
    );
    // 按书/集合定位检索块（限定范围的向量检索、重建时的整本删除）都靠它，没有就是全标签扫描。
    await this.driver.executeQuery(
      "CREATE INDEX tianwang_chunk_book IF NOT EXISTS FOR (c:TianwangChunk) ON (c.bookId)",
      {}, this.routing(),
    );
  }

  async replaceBookChunks(
    bookId: string,
    sourceRevision: string | undefined,
    chunks: ReadonlyArray<TianwangChunkInput>,
  ): Promise<void> {
    /**
     * DETACH：chunk 会被图谱回链（lookupGraphRagNode 按 chapterNumber/nodeUuid
     * 关联到章节与实体），裸 DELETE 在**重建索引**时必然撞上
     * "still has relationships" —— 首次写入没关系所以测不出来，
     * 第二次拆同一本书整个 workflow 就挂了。
     */
    await this.driver.executeQuery(
      "MATCH (c:TianwangChunk {bookId: $bookId}) DETACH DELETE c",
      { bookId }, this.routing(),
    );
    if (chunks.length === 0) return;
    await this.driver.executeQuery(
      `UNWIND $chunks AS chunk
       CREATE (c:TianwangChunk {
         id: chunk.id, bookId: $bookId, sourceRevision: $sourceRevision,
         chapterNumber: chunk.chapterNumber, chunkIndex: chunk.chunkIndex,
         title: chunk.title, text: chunk.text, chapterSha256: chunk.chapterSha256,
         kind: chunk.kind, assetType: chunk.assetType, summary: chunk.summary,
         filePath: chunk.filePath, nodeUuid: chunk.nodeUuid,
         entityKind: chunk.entityKind, agentType: chunk.agentType, genre: chunk.genre,
         embedding: chunk.embedding
       })`,
      {
        bookId,
        sourceRevision,
        // JS numbers arrive as neo4j Floats; wrap ordinals so stored
        // properties stay Integers (matches the codebase's neo4j.int usage).
        chunks: chunks.map((chunk) => {
          const classification = normalizeAgentClassification({ kind: chunk.entityKind, agentType: chunk.agentType });
          return {
            ...chunk,
            ...(chunk.entityKind ? { entityKind: classification.kind, agentType: classification.agentType || undefined } : {}),
            kind: chunk.kind ?? "chapter",
            chapterNumber: neo4j.int(chunk.chapterNumber),
            chunkIndex: neo4j.int(chunk.chunkIndex),
            embedding: [...chunk.embedding],
          };
        }),
      },
      this.routing(),
    );
  }

  /**
   * 删掉某一章的正文块（修订/编辑后重新入库前调用）：新正文分块数可能更少，
   * 只 upsert 会留下旧块，检索命中已被改掉的内容。只删 kind=chapter，不碰资产卡。
   */
  async deleteChapterChunks(bookId: string, chapterNumber: number): Promise<void> {
    await this.driver.executeQuery(
      "MATCH (c:TianwangChunk {bookId: $bookId}) WHERE c.chapterNumber = $chapterNumber AND coalesce(c.kind, 'chapter') = 'chapter' DETACH DELETE c",
      { bookId, chapterNumber: neo4j.int(chapterNumber) }, this.routing(),
    );
  }

  /** 某章已入库正文块：按块序返回文本与入库时的正文指纹（判断要不要重入库）。 */
  async chapterChunks(bookId: string, chapterNumber: number): Promise<{ texts: string[]; sha: string | null }> {
    const result = await this.driver.executeQuery(
      `MATCH (c:TianwangChunk {bookId: $bookId}) WHERE c.chapterNumber = $chapterNumber AND coalesce(c.kind, 'chapter') = 'chapter'
       RETURN c.text AS text, c.chapterSha256 AS sha ORDER BY c.chunkIndex`,
      { bookId, chapterNumber: neo4j.int(chapterNumber) }, this.routing(),
    );
    const texts = result.records.map((record) => String(record.get("text") ?? ""));
    const shas = new Set(result.records.map((record) => record.get("sha") as string | null));
    return { texts, sha: shas.size === 1 ? [...shas][0] ?? null : null };
  }

  /** 内容没变时只补正文指纹，不重新向量化与实体抽取。 */
  async stampChapterSha(bookId: string, chapterNumber: number, sha: string): Promise<void> {
    await this.driver.executeQuery(
      `MATCH (c:TianwangChunk {bookId: $bookId}) WHERE c.chapterNumber = $chapterNumber AND coalesce(c.kind, 'chapter') = 'chapter'
       SET c.chapterSha256 = $sha`,
      { bookId, chapterNumber: neo4j.int(chapterNumber), sha }, this.routing(),
    );
  }

  async deleteBook(bookId: string): Promise<void> {
    await this.driver.executeQuery(
      "MATCH (c:TianwangChunk {bookId: $bookId}) DETACH DELETE c",
      { bookId }, this.routing(),
    );
  }

  /**
   * P0-5:按 id MERGE 写入(不删其他 kind 的 chunk)——asset 与章节 chunk 共存。
   * 与 replaceBookChunks(整书替换)互补:asset 卡增量用 upsert,章节用 replace。
   */
  async upsertChunks(
    bookId: string,
    chunks: ReadonlyArray<TianwangChunkInput>,
  ): Promise<void> {
    if (chunks.length === 0) return;
    await this.driver.executeQuery(
      `UNWIND $chunks AS chunk
       MERGE (c:TianwangChunk {id: chunk.id})
       SET c.bookId = $bookId,
           c.chapterNumber = chunk.chapterNumber,
           c.chunkIndex = chunk.chunkIndex,
           c.title = chunk.title,
           c.text = chunk.text,
           c.chapterSha256 = chunk.chapterSha256,
           c.kind = chunk.kind,
           c.assetType = chunk.assetType,
           c.summary = chunk.summary,
           c.filePath = chunk.filePath,
           c.nodeUuid = chunk.nodeUuid,
           c.embeddingFingerprint = chunk.embeddingFingerprint,
           c.embeddingPending = coalesce(chunk.embeddingPending, false),
           c.embedding = chunk.embedding`,
      {
        bookId,
        chunks: chunks.map((chunk) => ({
          ...chunk,
          kind: chunk.kind ?? "chapter",
          chapterNumber: neo4j.int(chunk.chapterNumber),
          chunkIndex: neo4j.int(chunk.chunkIndex),
          embedding: [...chunk.embedding],
        })),
      },
      this.routing(),
    );
  }

  /** Reuse stored vectors; missing vectors remain durable work for source resume. */
  async collectionChunks(bookIds: readonly string[], ids?: readonly string[]): Promise<Array<TianwangChunkInput & { bookId: string }>> {
    const result = await this.driver.executeQuery(
      `MATCH (c:TianwangChunk) WHERE c.bookId IN $bookIds
       AND CASE WHEN $ids IS NULL THEN c.embeddingPending = true ELSE c.id IN $ids END
       RETURN properties(c) AS chunk`, { bookIds: [...bookIds], ids: ids ? [...ids] : null }, this.routing());
    return result.records.map(record => {
      const chunk = record.get("chunk");
      return { ...chunk, chapterNumber: neo4j.isInt(chunk.chapterNumber) ? chunk.chapterNumber.toNumber() : chunk.chapterNumber,
        chunkIndex: neo4j.isInt(chunk.chunkIndex) ? chunk.chunkIndex.toNumber() : chunk.chunkIndex, embedding: chunk.embedding ?? [] };
    });
  }

  async completeCollectionEmbeddings(bookId: string, chunks: readonly TianwangChunkInput[], reusable = true): Promise<void> {
    await this.driver.executeQuery(`UNWIND $chunks AS chunk
      MATCH (c:TianwangChunk {bookId:$bookId, id:chunk.id})
      WHERE c.embeddingFingerprint = chunk.embeddingFingerprint
      SET c.embedding = chunk.embedding, c.embeddingPending = false,
          c.embeddingFingerprint = CASE WHEN $reusable THEN c.embeddingFingerprint ELSE null END`,
      { bookId, reusable, chunks: chunks.map(chunk => ({ id: chunk.id, embeddingFingerprint: chunk.embeddingFingerprint, embedding: [...chunk.embedding] })) }, this.routing());
  }

  /** Replace one chapter in one Neo4j transaction, after vectors are ready. */
  async replaceChapterChunks(bookId: string, chapterNumber: number, chunks: ReadonlyArray<TianwangChunkInput>): Promise<void> {
    const session = this.driver.session({ database: this.database });
    try {
      await session.executeWrite(async tx => {
        await tx.run("MATCH (c:TianwangChunk {bookId: $bookId}) WHERE c.chapterNumber=$chapterNumber AND coalesce(c.kind,'chapter')='chapter' DETACH DELETE c",
          { bookId, chapterNumber: neo4j.int(chapterNumber) });
        if (chunks.length) await tx.run(`UNWIND $chunks AS chunk
       MERGE (c:TianwangChunk {id: chunk.id})
       SET c.bookId = $bookId,
           c.chapterNumber = chunk.chapterNumber,
           c.chunkIndex = chunk.chunkIndex,
           c.title = chunk.title,
           c.text = chunk.text,
           c.chapterSha256 = chunk.chapterSha256,
           c.kind = chunk.kind,
           c.assetType = chunk.assetType,
           c.summary = chunk.summary,
           c.filePath = chunk.filePath,
           c.nodeUuid = chunk.nodeUuid,
           c.embedding = chunk.embedding,
           c.graphEntityNames = chunk.graphEntityNames,
           c.graphEntityTypes = chunk.graphEntityTypes`, {
          bookId, chunks: chunks.map(chunk => ({ ...chunk, kind: chunk.kind ?? "chapter",
            chapterNumber: neo4j.int(chunk.chapterNumber), chunkIndex: neo4j.int(chunk.chunkIndex), embedding: [...chunk.embedding] })),
        });
      });
    } finally { await session.close(); }
  }

  /** Refresh only metadata/ownership; retain vectors and the original NER result. */
  async repairChapterChunks(bookId: string, chapterNumber: number, title: string, graphId: string): Promise<void> {
    await this.driver.executeQuery(
      `MATCH (c:TianwangChunk {bookId: $bookId})
       WHERE c.chapterNumber = $chapterNumber AND coalesce(c.kind, 'chapter') = 'chapter'
       OPTIONAL MATCH (c)-[r:BELONGS_TO]->(n) WHERE n:Chapter OR n:Entity
       WITH c, collect(r) AS links,
            collect(CASE WHEN n:Entity THEN {name: n.name, type: coalesce(n.type, 'Entity')} END) AS legacyEntities
       WITH c, links, CASE WHEN c.graphEntityNames IS NULL THEN legacyEntities
            ELSE [i IN range(0, size(c.graphEntityNames) - 1) |
              {name: c.graphEntityNames[i], type: coalesce(c.graphEntityTypes[i], 'Entity')}] END AS entities
       SET c.title = $title,
           c.graphEntityNames = [entity IN entities | entity.name],
           c.graphEntityTypes = [entity IN entities | entity.type]
       FOREACH (link IN links | DELETE link)
       MERGE (chapter:Chapter {graph_id: $graphId, number: $chapterNumber})
       MERGE (c)-[:BELONGS_TO]->(chapter)
       FOREACH (entity IN entities |
         MERGE (e:Entity {graph_id: $graphId, name: entity.name})
         SET e.type = CASE WHEN e.type IS NULL OR e.type = 'Entity' THEN entity.type ELSE e.type END,
             e.uuid = coalesce(e.uuid, randomUUID())
         MERGE (c)-[:BELONGS_TO]->(e))`,
      { bookId, chapterNumber: neo4j.int(chapterNumber), title, graphId }, this.routing(),
    );
  }

  async vectorSearch(
    bookId: string,
    embedding: ReadonlyArray<number>,
    limit: number,
    filters: Readonly<{ entityKind?: string; agentType?: string; genre?: string }> = {},
  ): Promise<TianwangScoredChunk[]> {
    const filterClauses = [
      ...(bookId ? ["node.bookId = $bookId"] : []),
      ...(filters.entityKind ? ["(node.entityKind = $entityKind OR toLower(node.entityKind) IN $entityKindAliases)"] : []),
      ...(filters.agentType ? ["(node.agentType = $agentType OR toLower(node.agentType) IN $agentTypeAliases)"] : []),
      ...(filters.genre ? ["node.genre = $genre"] : []),
    ].join(" AND ");
    /*
     * 限定了书/集合：只在这本书的块里算相似度（bookId 有索引）。
     *
     * 原来是向量索引先在**全库**取前 limit 条、再按 bookId 过滤——线上两万多块，
     * 全库最近的 24 条大多不是这本书的，过滤完常常一条不剩，检索就「空了」。
     * 不限范围（全库检索）才走向量索引的近似近邻。
     */
    const result = await this.driver.executeQuery<EagerResult<ChunkRecordEntries>>(
      bookId
        ? `MATCH (node:TianwangChunk {bookId: $bookId})
           WHERE node.embedding IS NOT NULL AND ${filterClauses}
           WITH node, vector.similarity.cosine(node.embedding, $embedding) AS score
           ORDER BY score DESC LIMIT $limit
           RETURN node, score`
        : `CALL db.index.vector.queryNodes('${TIANWANG_CHUNK_VECTOR_INDEX}', $limit, $embedding)
           YIELD node, score
           WHERE ${filterClauses || 'true'}
           RETURN node, score`,
      // db.index.vector.queryNodes requires an Integer limit; a JS number
      // parameter is sent as Float and would raise a type mismatch.
      { bookId, embedding: [...embedding], limit: neo4j.int(limit), ...classificationFilters(filters) }, this.routing(),
    );
    return result.records.map((record) => ({
      ...toChunk(record.get("node").properties),
      score: record.get("score"),
    }));
  }

  async fulltextSearch(
    bookId: string,
    query: string,
    limit: number,
    filters: Readonly<{ entityKind?: string; agentType?: string; genre?: string }> = {},
  ): Promise<TianwangScoredChunk[]> {
    const terms = query.replace(FULLTEXT_SPECIALS, " ").split(/\s+/u).filter(Boolean);
    if (terms.length === 0) return [];
    const bookTerms = bookId
      ? [...new Set(Array.from(BOOK_TERM_SEGMENTER.segment(terms.join(" ").toLowerCase()))
          .filter((entry) => entry.isWordLike)
          .map((entry) => entry.segment))]
      : [];
    if (bookId && bookTerms.length === 0) return [];
    const filterClauses = [
      ...(filters.entityKind ? ["(node.entityKind = $entityKind OR toLower(node.entityKind) IN $entityKindAliases)"] : []),
      ...(filters.agentType ? ["(node.agentType = $agentType OR toLower(node.agentType) IN $agentTypeAliases)"] : []),
      ...(filters.genre ? ["node.genre = $genre"] : []),
    ].join(" AND ");
    // With a book or collection selected, use the bookId range index first.
    // A WHERE after procedure YIELD only filters the shared Lucene index's hits.
    const result = await this.driver.executeQuery<EagerResult<ChunkRecordEntries>>(
      bookId
        ? `MATCH (node:TianwangChunk {bookId: $bookId})
           USING INDEX node:TianwangChunk(bookId)
           WHERE ${filterClauses || 'true'}
           WITH node, toLower(coalesce(node.title, '')) AS title, toLower(coalesce(node.text, '')) AS body
           WITH node, size([term IN $terms WHERE title CONTAINS term OR body CONTAINS term]) AS matches
           WHERE matches > 0
           RETURN node, toFloat(matches) AS score
           ORDER BY score DESC, node.id ASC LIMIT $limit`
        : `CALL db.index.fulltext.queryNodes('${TIANWANG_CHUNK_FULLTEXT_INDEX}', $query)
           YIELD node, score
           WHERE ${filterClauses || 'true'}
           RETURN node, score LIMIT $limit`,
      // 词之间是「或」：命中越多分越高。原来用 AND，模型一句话里只要有一个词不在书里就一条不返回。
      {
        ...(bookId ? { bookId, terms: bookTerms } : { query: terms.join(" OR ") }),
        limit: neo4j.int(limit),
        ...classificationFilters(filters),
      }, this.routing(),
    );
    return result.records.map((record) => ({
      ...toChunk(record.get("node").properties),
      score: record.get("score"),
    }));
  }

  /**
   * 图谱硬关联回查(1.1):按 BELONGS_TO 边直接取命中块关联的 Chapter/Entity,
   * 不再按 chapterNumber/nodeUuid 软查(精准、图数据库原生一跳)。
   */
  /**
   * 历史 chunk 自愈回填:早期入库的 chunk 没有 BELONGS_TO 边(建边逻辑后补),
   * 按 chunk.id 的 `${bookId}:${chapterNumber}:${chunkIndex}` 结构补建 Chapter
   * 节点与边(幂等,已有边的跳过;集合类 chunk 形状不符自动排除)。
   * RAG 命中的节点聚合(全库图谱搜索)依赖这些边。
   */
  async backfillChapterLinks(): Promise<number> {
    const result = await this.driver.executeQuery(
      `MATCH (c:TianwangChunk) WHERE NOT (c)-[:BELONGS_TO]->()
       WITH c, split(c.id, ':') AS parts
       WHERE size(parts) = 3 AND parts[1] IS NOT NULL AND toInteger(parts[1]) IS NOT NULL AND toInteger(parts[1]) > 0
       MERGE (ch:Chapter {graph_id: c.bookId, number: toInteger(parts[1])})
         ON CREATE SET ch.title = c.title
       MERGE (c)-[:BELONGS_TO]->(ch)
       RETURN count(*) AS linked`,
      {},
      this.routing(),
    );
    const value = result.records[0]?.get("linked");
    return typeof value === "number" ? value : (value?.toNumber?.() ?? 0);
  }

  async getChunkGraphNode(chunkId: string): Promise<{
    readonly chapter?: { readonly elementId?: string; readonly title?: string; readonly summary?: string } | null;
    readonly entity?: { readonly elementId?: string; readonly name?: string; readonly type?: string; readonly persona?: string } | null;
  } | null> {
    const result = await this.driver.executeQuery(
      `MATCH (c:TianwangChunk {id: $chunkId})-[:BELONGS_TO]->(n)
       WHERE n:Chapter OR n:Entity
       RETURN labels(n) AS labels, elementId(n) AS elementId, n`,
      { chunkId },
      this.routing(),
    );
    let chapter: { elementId?: string; title?: string; summary?: string } | null = null;
    let entity: { elementId?: string; name?: string; type?: string; persona?: string } | null = null;
    for (const record of result.records) {
      const labels = record.get("labels") as string[];
      const elementId = record.get("elementId");
      const node = record.get("n") as Node;
      const props = (node.properties ?? {}) as Record<string, unknown>;
      if (labels.includes("Chapter")) {
        chapter = {
          ...(elementId != null ? { elementId: String(elementId) } : {}),
          ...(props.title != null ? { title: String(props.title) } : {}),
          ...(props.summary != null ? { summary: String(props.summary) } : {}),
        };
      } else if (labels.includes("Entity")) {
        entity = {
          ...(elementId != null ? { elementId: String(elementId) } : {}),
          ...(props.name != null ? { name: String(props.name) } : {}),
          ...(props.type != null ? { type: String(props.type) } : {}),
          ...(props.persona != null ? { persona: String(props.persona) } : {}),
        };
      }
    }
    return chapter || entity ? { ...(chapter ? { chapter } : {}), ...(entity ? { entity } : {}) } : null;
  }

  /**
   * 图谱硬关联(首次入库；修复走 repairChapterChunks):块 → Chapter/Entity 的 BELONGS_TO 边。
   * graphId 显式传入(统一 graph_id 命名空间,不再假设 bookId == graphId)。
   * - chapterLinks:块 → Chapter(按 chapterNumber,精确章节归属)。
   * - entityLinks:块 → Entity(按实体名 MERGE,NER 入库把边写全)。
   * 返回建成的 entity 边数量。
   */
  async linkChunkGraph(
    graphId: string,
    input: {
      readonly chapterLinks?: ReadonlyArray<{ readonly chunkId: string; readonly chapterNumber: number }>;
      readonly entityLinks?: ReadonlyArray<{ readonly chunkId: string; readonly entityName: string; readonly entityType?: string }>;
    },
  ): Promise<number> {
    let entityEdgeCount = 0;
    const chapterLinks = (input.chapterLinks ?? []).filter((link) => link.chunkId && Number.isInteger(link.chapterNumber) && link.chapterNumber > 0);
    if (chapterLinks.length > 0) {
      await this.driver.executeQuery(
        `UNWIND $links AS link
         MATCH (c:TianwangChunk {id: link.chunkId})
         MERGE (chapter:Chapter {graph_id: $graphId, number: link.chapterNumber})
         MERGE (c)-[:BELONGS_TO]->(chapter)`,
        {
          graphId,
          links: chapterLinks.map((link) => ({ chunkId: link.chunkId, chapterNumber: neo4j.int(link.chapterNumber) })),
        },
        this.routing(),
      );
    }
    const entityLinks = (input.entityLinks ?? []).filter((link) => link.chunkId && link.entityName?.trim());
    if (entityLinks.length > 0) {
      await this.driver.executeQuery(
        `UNWIND $links AS link
         MATCH (c:TianwangChunk {id: link.chunkId})
         MERGE (e:Entity {graph_id: $graphId, name: link.entityName})
         SET e.type = CASE WHEN e.type IS NULL OR e.type = 'Entity' THEN coalesce(link.entityType, 'Entity') ELSE e.type END,
             e.uuid = coalesce(e.uuid, link.uuid)
         MERGE (c)-[:BELONGS_TO]->(e)`,
        {
          graphId,
          links: entityLinks.map((link) => ({
            chunkId: link.chunkId,
            entityName: link.entityName.trim(),
            entityType: link.entityType?.trim() || "Entity",
            uuid: randomUUID(),
          })),
        },
        this.routing(),
      );
      entityEdgeCount = entityLinks.length;
    }
    return entityEdgeCount;
  }

  private routing(): { database?: string } {
    return this.database ? { database: this.database } : {};
  }
}

// Properties read back from neo4j may hold Integer objects (lossless integers
// are enabled by default); Number(...) covers Integer, number and bigint.
function toChunk(properties: Record<string, unknown>): Omit<TianwangScoredChunk, "score"> {
  return {
    id: String(properties.id),
    chapterNumber: Number(properties.chapterNumber),
    chunkIndex: Number(properties.chunkIndex),
    title: String(properties.title),
    text: String(properties.text),
    chapterSha256: String(properties.chapterSha256),
    ...(properties.kind ? { kind: properties.kind as "chapter" | "asset" } : {}),
    ...(properties.assetType ? { assetType: String(properties.assetType) } : {}),
    ...(properties.summary ? { summary: String(properties.summary) } : {}),
    ...(properties.filePath ? { filePath: String(properties.filePath) } : {}),
    ...(properties.nodeUuid ? { nodeUuid: String(properties.nodeUuid) } : {}),
  };
}
