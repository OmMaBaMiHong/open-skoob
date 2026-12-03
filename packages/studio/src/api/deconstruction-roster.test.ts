import { expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ source: vi.fn(), query: vi.fn(), save: vi.fn(), bind: vi.fn() }));
vi.mock("@skoob/core/db", () => ({
  readSourceRow: db.source, queryStrict: db.query, upsertAgent: db.save, bindAgentToBook: db.bind,
  agentUid: () => "historical-uid",
}));
import { syncDeconstructionExpertTeam } from "./deconstruction-expert-team.js";

it("assigns a book role UID before profile enrichment and keeps it on later syncs", async () => {
  db.source.mockResolvedValue({ ownerUserId: "owner", sourceId: "book" });
  db.query.mockResolvedValue([]);
  db.save.mockImplementation(async record => record);
  const entity: Record<string, unknown> = { type: "Character", name: "法医" };
  const graph = {
    executeRead: async (query: string) => query.includes("AS uid")
      ? [{ uid: entity.agent_uid }]
      : [{ nodeId: "role", entity }, { nodeId: "artifact", entity: { type: "Artifact", name: "公文包" } }],
    executeWrite: async (_query: string, params: Record<string, unknown>) => { entity.agent_uid ||= params.uid; },
  };
  expect(await syncDeconstructionExpertTeam(graph as never, "book")).toBe(1);
  expect(entity.agent_uid).toMatch(/^a_/);
  expect(db.save).toHaveBeenCalledWith(expect.objectContaining({ uid: entity.agent_uid, name: "法医", kind: "character" }));
  entity.persona = "严谨";
  expect(await syncDeconstructionExpertTeam(graph as never, "book")).toBe(1);
  expect(db.save).toHaveBeenLastCalledWith(expect.objectContaining({ uid: entity.agent_uid, persona: "严谨" }));
  expect(db.bind).toHaveBeenLastCalledWith({ uid: entity.agent_uid, bookId: "book", role: "cast" });
});
