import { beforeEach, expect, it, vi } from "vitest";
const calls = vi.hoisted(() => ({ access: vi.fn(), neo4j: vi.fn(), llm: vi.fn(), query: vi.fn() }));
vi.mock("./resource-access.js", async original => ({ ...await original<typeof import("./resource-access.js")>(), assertGraphAccessInContext: calls.access }));
vi.mock("./user-llm.js", () => ({ resolveCurrentUserLLM: calls.llm }));
vi.mock("@skoob/core/db", () => ({ queryStrict: calls.query, listBookCast: vi.fn(), listAgents: vi.fn() }));
import { createKbService } from "./kb-service.js";
beforeEach(() => { vi.clearAllMocks(); calls.query.mockResolvedValue([{ graph_id: "private-revision" }]); calls.access.mockRejectedValue(new Error("UNLOCK_REQUIRED")); });
it("guards all knowledge tools before opening Neo4j or calling a model", async () => {
  const kb = createKbService({ projectRoot: "/tmp", getNeo4j: calls.neo4j });
  for (const invoke of [() => kb.ask({ slug: "private", question: "q" }),
      () => kb.characterDossier({ slug: "private", name: "n" }),
      () => kb.consultExpert({ slug: "private", name: "n", question: "q", mode: "advice" })]) {
    await expect(invoke()).rejects.toThrow("UNLOCK_REQUIRED");
  }
  expect(calls.access).toHaveBeenCalledTimes(3);
  expect(calls.access).toHaveBeenLastCalledWith("private-revision", true);
  expect(calls.neo4j).not.toHaveBeenCalled(); expect(calls.llm).not.toHaveBeenCalled();
});
