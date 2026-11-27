import { expect, it, vi } from "vitest";
const guards = vi.hoisted(() => ({ graph: vi.fn(), retrieve: vi.fn(), rag: vi.fn() }));
vi.mock("./resource-access.js", () => ({ assertGraphAccessInContext: guards.graph }));
vi.mock("./auth-context.js", () => ({ currentIdentity: () => ({ userId: null }) }));
vi.mock("./novel-source-service.js", () => ({ novelSkillService: () => ({}) }));
vi.mock("@skoob/tianwang", async original => ({
  ...await original<object>(),
  createTianwangRetrieval: () => ({ chunkStore: {}, createRetriever: guards.retrieve, close: async () => {} }),
  queryGraphRAG: guards.rag,
}));
import { createLocalTianwangClient } from "./engine-local-adapters.js";
it("checks book permission before either retrieval path and rejects unscoped queries", async () => {
  const client = createLocalTianwangClient({ projectRoot: "/tmp", graphRagDeps: {} as never });
  guards.graph.mockRejectedValue(Object.assign(new Error("private"), { httpStatus: 404 }));
  await expect(client.createRetriever("private-book")).rejects.toMatchObject({ httpStatus: 404 });
  await expect(client.queryGraphRag({ bookId: "private-book", question: "query" })).rejects.toMatchObject({ httpStatus: 404 });
  expect(guards.graph).toHaveBeenCalledWith("private-book", true);
  expect(guards.retrieve).not.toHaveBeenCalled();
  expect(guards.rag).not.toHaveBeenCalled();
  await expect(client.queryGraphRag({ question: "query" })).rejects.toThrow("bookId is required");
});
