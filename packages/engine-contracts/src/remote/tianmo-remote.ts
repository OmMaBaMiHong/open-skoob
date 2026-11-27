import type {
  HotboardCategoryId,
  HotboardSearchResult,
  HotboardSnapshot,
  TianmoHotboardPort,
} from "../tianmo.js";
import type { EngineFetch } from "./http.js";

interface RemoteTianmoOptions {
  readonly fetch: EngineFetch;
}

export function createRemoteTianmoHotboard(options: RemoteTianmoOptions): TianmoHotboardPort {
  const engineFetch = options.fetch;
  return {
    async listBoards(input?: { readonly categoryId?: HotboardCategoryId }) {
      const query = input?.categoryId ? `?category=${encodeURIComponent(input.categoryId)}` : "";
      const result = await engineFetch<{ readonly boards: ReadonlyArray<HotboardSnapshot> }>(
        `/api/v1/tianmo/hotboard/boards${query}`,
      );
      return result.boards;
    },
    async search(keywords) {
      return engineFetch<HotboardSearchResult>("/api/v1/tianmo/hotboard/search", {
        method: "POST",
        body: JSON.stringify({ keywords }),
      });
    },
  };
}
