import { createHash } from "node:crypto";
import neo4j, { type Driver, type EagerResult, type ManagedTransaction, type Node } from "neo4j-driver";
import type {
  TianwangMemoryProjection,
  TianwangMemoryRetrieval,
} from "../../retrieval.js";
import type { TianwangScoredChunk } from "./neo4j-chunk-store.js";
import { recallGraphChunks } from "./graph-rag.js";
import type { TianwangEmbedder } from "./embeddings.js";
import type { TianwangReranker } from "./reranker.js";

type MemoryProjectionBody = Omit<TianwangMemoryProjection, "digest">;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** SHA-256 of the immutable projection body; object keys sort recursively and chunk order is preserved. */
export function memoryProjectionDigest(projection: MemoryProjectionBody): string {
  return createHash("sha256").update(canonicalJson({
    collectionKey: projection.collectionKey,
    revisionId: projection.revisionId,
    contentHash: projection.contentHash,
    compilerVersion: projection.compilerVersion,
    chunks: projection.chunks,
  })).digest("hex");
}

export interface TianwangNeo4jMemoryStoreOptions {
  readonly driver: Driver;
  readonly database?: string;
  readonly embedder: TianwangEmbedder;
  readonly reranker: TianwangReranker;
}

const VECTOR_SEARCH = `
  MATCH (node:TianwangMemoryChunk)
  WHERE node.collectionKey = $collectionKey
    AND node.id IN $allowedChunkIds
    AND node.embedding IS NOT NULL
  WITH node, vector.similarity.cosine(node.embedding, $embedding) AS score
  ORDER BY score DESC, node.id ASC
  LIMIT $limit
  RETURN node, score`;

/*
 * Deliberately use scoped Cypher token matching instead of the global fulltext
 * index. Scope and allowed IDs are filtered before candidate matching and
 * scoring, so an unauthorized node cannot consume the lexical topK.
 */
const TEXT_SEARCH = `
  MATCH (node:TianwangMemoryChunk)
  WHERE node.collectionKey = $collectionKey
    AND node.id IN $allowedChunkIds
  WITH node, [term IN $terms WHERE
    toLower(coalesce(node.title, '')) CONTAINS term OR toLower(node.text) CONTAINS term
  ] AS matchedTerms
  WHERE size(matchedTerms) > 0
  WITH node, size(matchedTerms) AS score
  ORDER BY score DESC, node.id ASC
  LIMIT $limit
  RETURN node, score`;

type MemoryChunkRecord = {
  readonly node: Node;
  readonly score: number;
  readonly [key: string]: unknown;
};

/** Private, revision-fenced Neo4j projection for authorized memory retrieval. */
export class TianwangNeo4jMemoryStore implements TianwangMemoryRetrieval {
  private readonly driver: Driver;
  private readonly database?: string;
  private readonly embedder: TianwangEmbedder;
  private readonly reranker: TianwangReranker;
  private schemaReady: Promise<void> | null = null;

  constructor(options: TianwangNeo4jMemoryStoreOptions) {
    this.driver = options.driver;
    this.database = options.database;
    this.embedder = options.embedder;
    this.reranker = options.reranker;
  }

  async upsert(projection: TianwangMemoryProjection): Promise<{ readonly digest: string; readonly chunkIds: ReadonlyArray<string> }> {
    validateProjection(projection);
    const { digest: _providedDigest, ...body } = projection;
    const expectedDigest = memoryProjectionDigest(body);
    if (projection.digest !== expectedDigest) throw new Error("MEMORY_PROJECTION_DIGEST_MISMATCH");

    await this.ensureSchema();
    const embeddings = projection.chunks.length > 0
      ? await this.embedder.embed(projection.chunks.map((chunk) => chunk.text))
      : [];
    validateEmbeddings(embeddings, projection.chunks.length, this.embedder.dimensions);

    const chunkIds = projection.chunks.map((chunk) => chunk.id);
    const chunks = projection.chunks.map((chunk, index) => ({
      ...chunk,
      embedding: embeddings[index] ?? [],
    }));
    const session = this.driver.session(this.routing());
    try {
      return await session.executeWrite(async (tx) => {
        if (!await this.lockScope(tx, projection.collectionKey)) throw new Error("MEMORY_SCOPE_PURGED");

        const revisionResult = await tx.run(
          `MERGE (revision:TianwangMemoryRevision {collectionKey: $collectionKey, revisionId: $revisionId})
           ON CREATE SET revision.tombstoned = false
           RETURN revision.tombstoned AS tombstoned, revision.digest AS digest`,
          { collectionKey: projection.collectionKey, revisionId: projection.revisionId },
        );
        const revisionRecord = revisionResult.records[0];
        if (revisionRecord?.get("tombstoned") === true) throw new Error("MEMORY_REVISION_TOMBSTONED");
        const persistedDigest = revisionRecord?.get("digest");
        if (persistedDigest != null && String(persistedDigest) !== projection.digest) {
          throw new Error("MEMORY_REVISION_IMMUTABLE_CONFLICT");
        }
        const idConflict = await tx.run(
          `MATCH (chunk:TianwangMemoryChunk {collectionKey: $collectionKey})
           WHERE chunk.id IN $chunkIds AND chunk.revisionId <> $revisionId
           RETURN chunk.id AS id LIMIT 1`,
          { collectionKey: projection.collectionKey, chunkIds, revisionId: projection.revisionId },
        );
        if (idConflict.records.length > 0) throw new Error("MEMORY_CHUNK_ID_IMMUTABLE_CONFLICT");

        await tx.run(
          `MATCH (revision:TianwangMemoryRevision {collectionKey: $collectionKey, revisionId: $revisionId})
           SET revision.digest = $digest,
               revision.contentHash = $contentHash,
               revision.compilerVersion = $compilerVersion,
               revision.chunkIds = $chunkIds`,
          {
            collectionKey: projection.collectionKey,
            revisionId: projection.revisionId,
            digest: projection.digest,
            contentHash: projection.contentHash,
            compilerVersion: projection.compilerVersion,
            chunkIds,
          },
        );
        await tx.run(
          `MATCH (chunk:TianwangMemoryChunk {collectionKey: $collectionKey, revisionId: $revisionId})
           WHERE NOT (chunk.id IN $chunkIds)
           DETACH DELETE chunk`,
          { collectionKey: projection.collectionKey, revisionId: projection.revisionId, chunkIds },
        );
        await tx.run(
          `UNWIND $chunks AS input
           MERGE (chunk:TianwangMemoryChunk {collectionKey: $collectionKey, id: input.id})
           SET chunk.revisionId = $revisionId,
               chunk.contentHash = $contentHash,
               chunk.compilerVersion = $compilerVersion,
               chunk.digest = $digest,
               chunk.title = input.title,
               chunk.text = input.text,
               chunk.chunkIndex = input.chunkIndex,
               chunk.embedding = input.embedding`,
          {
            collectionKey: projection.collectionKey,
            revisionId: projection.revisionId,
            contentHash: projection.contentHash,
            compilerVersion: projection.compilerVersion,
            digest: projection.digest,
            chunks,
          },
        );

        return await this.verifyPersistedReceipt(tx, projection);
      });
    } finally {
      await session.close();
    }
  }

  async invalidate(collectionKey: string, revisionIds: ReadonlyArray<string>): Promise<void> {
    requireScope(collectionKey);
    const uniqueRevisionIds = [...new Set(revisionIds)];
    if (uniqueRevisionIds.length === 0) return;
    if (uniqueRevisionIds.some((revisionId) => typeof revisionId !== "string" || revisionId.length === 0)) {
      throw new Error("MEMORY_REVISION_ID_INVALID");
    }
    await this.ensureSchema();
    const session = this.driver.session(this.routing());
    try {
      await session.executeWrite(async (tx) => {
        const scopeActive = await this.lockScope(tx, collectionKey);
        if (!scopeActive) return;
        await tx.run(
          `UNWIND $revisionIds AS revisionId
           MERGE (revision:TianwangMemoryRevision {collectionKey: $collectionKey, revisionId: revisionId})
           ON CREATE SET revision.tombstoned = true
           SET revision.tombstoned = true`,
          { collectionKey, revisionIds: uniqueRevisionIds },
        );
        await tx.run(
          `MATCH (chunk:TianwangMemoryChunk {collectionKey: $collectionKey})
           WHERE chunk.revisionId IN $revisionIds
           DETACH DELETE chunk`,
          { collectionKey, revisionIds: uniqueRevisionIds },
        );
      });
    } finally {
      await session.close();
    }
  }

  async purge(collectionKey: string): Promise<void> {
    requireScope(collectionKey);
    await this.ensureSchema();
    const session = this.driver.session(this.routing());
    try {
      await session.executeWrite(async (tx) => {
        await tx.run(
          `MERGE (scope:TianwangMemoryScope {collectionKey: $collectionKey})
           SET scope.writeFence = coalesce(scope.writeFence, 0) + 1,
               scope.purged = true`,
          { collectionKey },
        );
        await tx.run(
          `MATCH (revision:TianwangMemoryRevision {collectionKey: $collectionKey})
           SET revision.tombstoned = true`,
          { collectionKey },
        );
        await tx.run(
          `MATCH (chunk:TianwangMemoryChunk {collectionKey: $collectionKey})
           DETACH DELETE chunk`,
          { collectionKey },
        );
      });
    } finally {
      await session.close();
    }
  }

  async search(collectionKey: string, allowedChunkIds: ReadonlyArray<string>, query: string, limit: number): Promise<string[]> {
    requireScope(collectionKey);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("MEMORY_SEARCH_LIMIT_INVALID");
    const allowedIds = [...new Set(allowedChunkIds.filter((id) => typeof id === "string" && id.length > 0))];
    if (allowedIds.length === 0 || !query.trim()) return [];
    await this.ensureSchema();
    const session = this.driver.session(this.routing());
    try {
      const scopeResult = await session.run(
        `MATCH (scope:TianwangMemoryScope {collectionKey: $collectionKey})
         RETURN coalesce(scope.purged, false) AS purged`,
        { collectionKey },
      );
      if (scopeResult.records[0]?.get("purged") === true) throw new Error("MEMORY_INDEX_INCOMPLETE");
      const readinessResult = await session.run(
        `MATCH (chunk:TianwangMemoryChunk {collectionKey: $collectionKey})
         WHERE chunk.id IN $allowedChunkIds
         MATCH (revision:TianwangMemoryRevision {collectionKey: $collectionKey, revisionId: chunk.revisionId})
         WHERE coalesce(revision.tombstoned, false) = false AND chunk.digest = revision.digest
         RETURN count(DISTINCT chunk.id) AS readyCount`,
        { collectionKey, allowedChunkIds: allowedIds },
      );
      if (Number(readinessResult.records[0]?.get("readyCount") ?? 0) !== allowedIds.length) {
        throw new Error("MEMORY_INDEX_INCOMPLETE");
      }
    } finally {
      await session.close();
    }

    const adapter = {
      vectorSearch: (_bookId: string, embedding: ReadonlyArray<number>, candidateLimit: number) =>
        this.vectorSearch(collectionKey, allowedIds, embedding, candidateLimit),
      fulltextSearch: (_bookId: string, text: string, candidateLimit: number) =>
        this.textSearch(collectionKey, allowedIds, text, candidateLimit),
    };
    const ranked = await recallGraphChunks(
      { chunkStore: adapter, embedder: this.embedder, reranker: this.reranker },
      { bookId: collectionKey, text: query, vectorTopK: limit, fulltextTopK: limit, rerankCandidates: limit },
    );
    return ranked.slice(0, limit).map(({ hit }) => hit.id);
  }

  private async ensureSchema(): Promise<void> {
    this.schemaReady ??= this.createSchema().catch((error: unknown) => {
      this.schemaReady = null;
      throw error;
    });
    await this.schemaReady;
  }

  private async createSchema(): Promise<void> {
    const routing = this.routing();
    await this.driver.executeQuery(
      "CREATE CONSTRAINT tianwang_memory_scope_key IF NOT EXISTS FOR (scope:TianwangMemoryScope) REQUIRE scope.collectionKey IS UNIQUE",
      {}, routing,
    );
    await this.driver.executeQuery(
      "CREATE CONSTRAINT tianwang_memory_revision_key IF NOT EXISTS FOR (revision:TianwangMemoryRevision) REQUIRE (revision.collectionKey, revision.revisionId) IS UNIQUE",
      {}, routing,
    );
    await this.driver.executeQuery(
      "CREATE CONSTRAINT tianwang_memory_chunk_key IF NOT EXISTS FOR (chunk:TianwangMemoryChunk) REQUIRE (chunk.collectionKey, chunk.id) IS UNIQUE",
      {}, routing,
    );
    await this.driver.executeQuery(
      "CREATE INDEX tianwang_memory_chunk_scope_revision IF NOT EXISTS FOR (chunk:TianwangMemoryChunk) ON (chunk.collectionKey, chunk.revisionId)",
      {}, routing,
    );
  }

  private async lockScope(tx: ManagedTransaction, collectionKey: string): Promise<boolean> {
    await tx.run(
      `MERGE (scope:TianwangMemoryScope {collectionKey: $collectionKey})
       SET scope.writeFence = coalesce(scope.writeFence, 0) + 1`,
      { collectionKey },
    );
    const result = await tx.run(
      `MATCH (scope:TianwangMemoryScope {collectionKey: $collectionKey})
       RETURN coalesce(scope.purged, false) AS purged`,
      { collectionKey },
    );
    return result.records[0]?.get("purged") !== true;
  }

  private async verifyPersistedReceipt(
    tx: ManagedTransaction,
    projection: TianwangMemoryProjection,
  ): Promise<{ readonly digest: string; readonly chunkIds: ReadonlyArray<string> }> {
    const revisionResult = await tx.run(
      `MATCH (revision:TianwangMemoryRevision {collectionKey: $collectionKey, revisionId: $revisionId})
       RETURN revision.digest AS digest, revision.chunkIds AS chunkIds`,
      { collectionKey: projection.collectionKey, revisionId: projection.revisionId },
    );
    const persistedRevision = revisionResult.records[0];
    const persistedDigest = persistedRevision?.get("digest");
    const persistedIdsValue = persistedRevision?.get("chunkIds");
    const persistedIds = Array.isArray(persistedIdsValue) ? persistedIdsValue.map(String) : [];
    const expectedIds = projection.chunks.map((chunk) => chunk.id);
    const chunksResult = await tx.run(
      `MATCH (chunk:TianwangMemoryChunk {collectionKey: $collectionKey, revisionId: $revisionId})
       WHERE chunk.id IN $chunkIds
       RETURN collect(chunk.id) AS chunkIds, collect(DISTINCT chunk.digest) AS digests`,
      { collectionKey: projection.collectionKey, revisionId: projection.revisionId, chunkIds: expectedIds },
    );
    const chunkRecord = chunksResult.records[0];
    const storedIdsValue = chunkRecord?.get("chunkIds");
    const storedIds = Array.isArray(storedIdsValue) ? storedIdsValue.map(String) : [];
    const storedDigestsValue = chunkRecord?.get("digests");
    const storedDigests = Array.isArray(storedDigestsValue) ? storedDigestsValue.map(String) : [];
    if (
      String(persistedDigest ?? "") !== projection.digest ||
      !sameStrings(persistedIds, expectedIds) ||
      !sameStringSet(storedIds, expectedIds) ||
      storedDigests.some((digest) => digest !== projection.digest)
    ) {
      throw new Error("MEMORY_PROJECTION_PERSISTENCE_VERIFICATION_FAILED");
    }
    return { digest: String(persistedDigest), chunkIds: persistedIds };
  }

  private async vectorSearch(
    collectionKey: string,
    allowedChunkIds: ReadonlyArray<string>,
    embedding: ReadonlyArray<number>,
    limit: number,
  ): Promise<TianwangScoredChunk[]> {
    if (allowedChunkIds.length === 0) return [];
    const result = await this.driver.executeQuery<EagerResult<MemoryChunkRecord>>(
      VECTOR_SEARCH,
      { collectionKey, allowedChunkIds: [...allowedChunkIds], embedding: [...embedding], limit: neo4j.int(limit) },
      this.routing(),
    );
    return result.records.map((record) => toScoredChunk(record.get("node"), record.get("score")));
  }

  private async textSearch(
    collectionKey: string,
    allowedChunkIds: ReadonlyArray<string>,
    query: string,
    limit: number,
  ): Promise<TianwangScoredChunk[]> {
    if (allowedChunkIds.length === 0) return [];
    const terms = lexicalTerms(query);
    if (terms.length === 0) return [];
    const result = await this.driver.executeQuery<EagerResult<MemoryChunkRecord>>(
      TEXT_SEARCH,
      { collectionKey, allowedChunkIds: [...allowedChunkIds], terms, limit: neo4j.int(limit) },
      this.routing(),
    );
    return result.records.map((record) => toScoredChunk(record.get("node"), record.get("score")));
  }

  private routing(): { readonly database?: string } {
    return this.database ? { database: this.database } : {};
  }
}

function validateProjection(projection: TianwangMemoryProjection): void {
  if (!projection || typeof projection !== "object") throw new Error("MEMORY_PROJECTION_INVALID");
  requireScope(projection.collectionKey);
  if (typeof projection.revisionId !== "string" || projection.revisionId.length === 0) throw new Error("MEMORY_REVISION_ID_INVALID");
  if (typeof projection.contentHash !== "string" || projection.contentHash.length === 0) throw new Error("MEMORY_CONTENT_HASH_INVALID");
  if (typeof projection.compilerVersion !== "string" || projection.compilerVersion.length === 0) throw new Error("MEMORY_COMPILER_VERSION_INVALID");
  if (!/^[a-f0-9]{64}$/u.test(projection.digest)) throw new Error("MEMORY_PROJECTION_DIGEST_INVALID");
  if (!Array.isArray(projection.chunks)) throw new Error("MEMORY_PROJECTION_CHUNKS_INVALID");
  const ids = new Set<string>();
  for (const [index, chunk] of projection.chunks.entries()) {
    if (!chunk || typeof chunk.id !== "string" || chunk.id.length === 0 || ids.has(chunk.id)) {
      throw new Error("MEMORY_PROJECTION_CHUNK_ID_INVALID");
    }
    if (chunk.chunkIndex !== index) throw new Error("MEMORY_PROJECTION_CHUNK_ORDER_INVALID");
    if (typeof chunk.title !== "string" || typeof chunk.text !== "string" || chunk.text.trim().length === 0) {
      throw new Error("MEMORY_PROJECTION_CHUNK_CONTENT_INVALID");
    }
    ids.add(chunk.id);
  }
}

function validateEmbeddings(embeddings: ReadonlyArray<ReadonlyArray<number>>, expectedCount: number, dimensions: number): void {
  if (!Number.isSafeInteger(dimensions) || dimensions < 1 || embeddings.length !== expectedCount) {
    throw new Error("MEMORY_EMBEDDING_COUNT_INVALID");
  }
  if (embeddings.some((embedding) => embedding.length !== dimensions || embedding.some((value) => !Number.isFinite(value)))) {
    throw new Error("MEMORY_EMBEDDING_DIMENSIONS_INVALID");
  }
}

function requireScope(collectionKey: string): void {
  if (typeof collectionKey !== "string" || collectionKey.trim().length === 0) throw new Error("MEMORY_COLLECTION_KEY_REQUIRED");
}

function sameStrings(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameStringSet(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return left.length === right.length && new Set(left).size === left.length && left.every((value) => right.includes(value));
}

function toScoredChunk(nodeValue: unknown, scoreValue: unknown): TianwangScoredChunk {
  const node = nodeValue as Node;
  const properties = node.properties as Record<string, unknown>;
  return {
    id: String(properties.id),
    chapterNumber: 0,
    chunkIndex: Number(properties.chunkIndex),
    title: String(properties.title ?? ""),
    text: String(properties.text ?? ""),
    chapterSha256: String(properties.contentHash ?? ""),
    score: Number(scoreValue),
    kind: "asset",
    assetType: "memory",
  };
}

/** Token substring scoring, including overlapping CJK bigrams; this is not Lucene fulltext. */
function lexicalTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const token of query.toLocaleLowerCase().normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? []) {
    const characters = Array.from(token);
    if (characters.length > 1 && characters.some((character) => /\p{Script=Han}/u.test(character))) {
      for (let index = 0; index < characters.length - 1; index += 1) {
        terms.add(`${characters[index]}${characters[index + 1]}`);
      }
    } else {
      terms.add(token);
    }
  }
  return [...terms];
}
