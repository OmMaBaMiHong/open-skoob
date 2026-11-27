import type {
  TianwangChapterRetriever,
  TianwangClient,
  TianwangGraphRagHit,
  TianwangGraphRagQuery,
  TianwangNovelSkillQueryInput,
  TianwangNovelSkillSummary,
} from "../tianwang.js";
import type { EngineFetch } from "./http.js";

interface RemoteTianwangOptions {
  readonly fetch: EngineFetch;
}

export function createRemoteTianwangClient(options: RemoteTianwangOptions): TianwangClient {
  const engineFetch = options.fetch;
  return {
    async createRetriever(bookRef): Promise<TianwangChapterRetriever> {
      const engineFetchRef = bookRef;
      return {
        retrieve: (input) =>
          engineFetch<import("../tianwang.js").TianwangRetrievalResult>("/api/v1/tianwang/retrieve", {
            method: "POST",
            body: JSON.stringify({ ...input, bookRef: engineFetchRef }),
          }),
      };
    },
    queryNovelSkill(input: TianwangNovelSkillQueryInput): Promise<unknown> {
      return engineFetch<unknown>("/api/v1/tianwang/novel-skill/query", {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    async listNovelSkills(): Promise<ReadonlyArray<TianwangNovelSkillSummary>> {
      const result = await engineFetch<{ readonly skills: ReadonlyArray<TianwangNovelSkillSummary> }>(
        "/api/v1/tianwang/novel-skill/list",
      );
      return result.skills;
    },
    async queryGraphRag(query: TianwangGraphRagQuery): Promise<ReadonlyArray<TianwangGraphRagHit>> {
      const result = await engineFetch<{ readonly hits: ReadonlyArray<TianwangGraphRagHit> }>(
        "/api/v1/tianwang/graph-rag",
        { method: "POST", body: JSON.stringify(query) },
      );
      return result.hits;
    },
  };
}
