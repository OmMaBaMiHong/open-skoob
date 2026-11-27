import { assertGraphAccessInContext } from "./resource-access.js";
import { currentIdentity } from "./auth-context.js";
/**
 * 三引擎 Local adapter(开源改造 Phase 1 · 收口点)。
 *
 * 这里是"本地引擎实现 → @skoob/engine-contracts 端口"的唯一装配处:
 * - Local 实现:进程内直连 @skoob/tianwang / @skoob/tianmo(免费/自部署形态)
 * - Remote 实现:@skoob/engine-contracts/remote(付费云 API 形态)
 *
 * 消费方(studio 路由、云 API、未来 CLI)只允许依赖契约端口,
 * 由架构边界测试(engine-boundary.test.ts)强制。
 */
import { createTianwangRetrieval, queryGraphRAG, type GraphRagDeps } from "@skoob/tianwang";
import { novelSkillService } from "./novel-source-service.js";
import { assertSafeBookId, StateManager } from "@skoob/core";
import type { HotboardService } from "@skoob/tianmo";
import type {
  HotboardSearchResult,
  HotboardSnapshot,
  TianmoHotboardPort,
  TianwangChapterRetriever,
  TianwangClient,
} from "@skoob/engine-contracts";

export interface LocalTianwangClientOptions {
  readonly projectRoot: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** 注入既有 GraphRagDeps(server 已构建时复用);缺省则按环境变量自建。 */
  readonly graphRagDeps?: GraphRagDeps | null;
}

/**
 * 天王本地客户端:hybrid 检索 + novel-skill 查询 + GraphRAG。
 * bookRef 语义为 bookId(本地解析为 books/<id> 目录)。
 */
export function createLocalTianwangClient(options: LocalTianwangClientOptions): TianwangClient & { close(): Promise<void> } {
  const environment = options.environment ?? process.env;
  const retrieval = createTianwangRetrieval(environment);
  // 母本查询：全进程共用的那一个（novel-source-service 装配），不再各建一个读错地方的实例。
  const novelSkillTools = novelSkillService();
  const state = new StateManager(options.projectRoot);

  async function requireBookDir(bookRef: string): Promise<string> {
    assertSafeBookId(bookRef);
    await assertGraphAccessInContext(bookRef, true);
    return state.bookDir(bookRef);
  }

  async function retrieverFor(bookRef: string): Promise<TianwangChapterRetriever> {
    if (!retrieval.chunkStore) {
      throw new Error("Tianwang hybrid retrieval requires SKOOB_NEO4J_* configuration.");
    }
    return retrieval.createRetriever(await requireBookDir(bookRef));
  }

  return {
    async createRetriever(bookRef) {
      return retrieverFor(bookRef);
    },
    queryNovelSkill: (input) => novelSkillTools.queryIndex(input),
    listNovelSkills: () => novelSkillTools.listNovelSkills(currentIdentity().userId),
    async queryGraphRag(query) {
      if (!query.bookId) throw new Error("bookId is required for scoped GraphRAG retrieval.");
      const bookId = await resolveGraphBookId(query.bookId);
      const deps = options.graphRagDeps !== undefined
        ? options.graphRagDeps
        : buildDefaultGraphRagDeps(retrieval.chunkStore, retrieval.embedder, retrieval.reranker);
      if (!deps) throw new Error("Tianwang GraphRAG requires SKOOB_NEO4J_* configuration.");
      const hits = await queryGraphRAG(deps, {
        bookId,
        query: query.question,
        topK: query.topK,
      });
      return hits.map((hit) => ({
        nodeId: hit.chunk.id,
        score: hit.score,
        text: hit.chunk.text,
      }));
    },
    close: () => retrieval.close(),
  };

  function resolveGraphBookId(bookRef: string): Promise<string> {
    return requireBookDir(bookRef).then(() => bookRef);
  }
}

function buildDefaultGraphRagDeps(
  chunkStore: ReturnType<typeof createTianwangRetrieval>["chunkStore"],
  embedder: ReturnType<typeof createTianwangRetrieval>["embedder"],
  reranker: ReturnType<typeof createTianwangRetrieval>["reranker"],
): GraphRagDeps | null {
  if (!chunkStore) return null;
  return { chunkStore, embedder, ...(reranker ? { reranker } : {}) };
}

/** 天魔热榜本地 adapter:只读端口包装(采集管线不外泄)。 */
export function createLocalTianmoHotboard(service: HotboardService): TianmoHotboardPort {
  return {
    async listBoards(input?): Promise<ReadonlyArray<HotboardSnapshot>> {
      const result = await service.getBoards({});
      const boards = result.boards;
      if (!input?.categoryId) return boards;
      return boards.filter((board) => board.category === input.categoryId);
    },
    async search(keywords): Promise<HotboardSearchResult> {
      type SearchMatch = HotboardSearchResult["matches"][number];
      const matches: SearchMatch[] = [];
      const seen = new Set<string>();
      for (const keyword of keywords) {
        const result = await service.search(keyword);
        for (const match of result.matches) {
          const key = `${match.boardId}:${match.item.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          matches.push(match);
        }
      }
      return { keywords: [...keywords], matches };
    },
  };
}
