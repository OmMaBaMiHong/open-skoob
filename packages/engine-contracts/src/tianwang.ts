/**
 * 天王引擎(Tianwang)客户端契约。
 *
 * 类型与 packages/tianwang 的 hybrid 检索层保持结构一致
 * (TianwangRetrievalEvidence/Result、TianwangChapterRetriever),
 * 使本地实现可直接赋给本端口,无需适配代码。
 */

export interface TianwangRetrievalEvidence {
  readonly nodeId: string;
  readonly sourcePath: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly contentSha256: string;
  readonly text: string;
  readonly reason: string;
}

export interface TianwangRetrievalResult {
  readonly status: "ok" | "stale";
  readonly evidence: ReadonlyArray<TianwangRetrievalEvidence>;
  readonly staleNodeIds: ReadonlyArray<string>;
  readonly searchedDepth: number;
}

export interface TianwangRetrieveInput {
  readonly query: string;
  readonly task: string;
  readonly maxEvidence: number;
  /** Only retrieve chapters strictly before this positive chapter number. */
  readonly beforeChapter?: number;
}

export interface TianwangChapterRetriever {
  retrieve(input: TianwangRetrieveInput): Promise<TianwangRetrievalResult>;
}

/** Accepted memory revision projected into an engine-independent retrieval index. */
export interface TianwangMemoryProjectionChunk {
  readonly id: string;
  readonly title: string;
  readonly text: string;
  readonly chunkIndex: number;
}

export interface TianwangMemoryProjection {
  readonly collectionKey: string;
  readonly revisionId: string;
  readonly contentHash: string;
  readonly compilerVersion: string;
  readonly digest: string;
  readonly chunks: ReadonlyArray<TianwangMemoryProjectionChunk>;
}

export interface TianwangMemoryRetrieval {
  upsert(projection: TianwangMemoryProjection): Promise<{ readonly digest: string; readonly chunkIds: ReadonlyArray<string> }>;
  invalidate(collectionKey: string, revisionIds: ReadonlyArray<string>): Promise<void>;
  purge(collectionKey: string): Promise<void>;
  search(collectionKey: string, allowedChunkIds: ReadonlyArray<string>, query: string, limit: number): Promise<string[]>;
}

/** Storage port shared by written books and object-store-backed source books. */
export interface TianwangIndexIO {
  readonly readIndex: () => Promise<string>;
  readonly writeIndex: (json: string) => Promise<void>;
  readonly readSource: (relPath: string) => Promise<string>;
}

export interface TianwangNovelSkillQueryInput {
  readonly skillId: string;
  readonly query: string;
  readonly limit: number;
}

export interface TianwangNovelSkillSummary {
  readonly skillId: string;
  readonly name: string;
  readonly sourceBookId: string;
}

/** GraphRAG 问答输入(全库图谱 Tab 的 RAG 能力)。bookId 由服务端做访问控制。 */
export interface TianwangGraphRagQuery {
  /** 限定检索的书(远端语义为资源 ID);缺省表示服务端许可范围内的全库。 */
  readonly bookId?: string;
  readonly question: string;
  readonly topK?: number;
}

export interface TianwangGraphRagHit {
  readonly nodeId: string;
  readonly score: number;
  readonly text?: string;
}

/**
 * 天王客户端端口。
 * - Local adapter:包装 @skoob/tianwang(Neo4j hybrid 检索)。
 * - Remote adapter:调用天王云 API(付费,API Key 计量)。
 */
export interface TianwangClient {
  /** 为指定书目录创建章节检索器(remote 实现下 bookId 即服务端资源 ID)。 */
  createRetriever(bookRef: string): Promise<TianwangChapterRetriever>;
  queryNovelSkill(input: TianwangNovelSkillQueryInput): Promise<unknown>;
  listNovelSkills(): Promise<ReadonlyArray<TianwangNovelSkillSummary>>;
  queryGraphRag(query: TianwangGraphRagQuery): Promise<ReadonlyArray<TianwangGraphRagHit>>;
}
