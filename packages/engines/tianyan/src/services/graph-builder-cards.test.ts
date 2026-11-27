import { expect, it, vi } from "vitest";
import { GraphBuilderService, queryAgentTemplates } from "./graph-builder.js";

it("projects template metadata and scopes IDs without reading template bodies", async () => {
  const read = vi.fn().mockResolvedValue([{ t: { id: "selected", name: "角色" } }]);
  const graph = { executeRead: read } as never;
  await queryAgentTemplates(graph, { summary: true, ids: ["selected"] });
  expect(read.mock.calls[0][0]).toContain("t{.id"); expect(read.mock.calls[0][0]).not.toContain(".content");
  expect(read.mock.calls[0][1]).toEqual({ ids: ["selected"] });
  read.mockClear(); await queryAgentTemplates(graph, { summary: true, ids: [] }); expect(read).not.toHaveBeenCalled();
});
it("reads short genre member cards while retaining full profiles for execution callers", async () => {
  const read = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ n: { agent_uid: "role-a", name: "角色", graph_id: "book-a", bio: "短简介" } }]);
  const builder = new GraphBuilderService({ executeRead: read } as never, {} as never, {} as never);
  const cards = await builder.loadGenreCluster("genre-a", true);
  expect(read.mock.calls[1][0]).toContain("bio:substring"); expect(read.mock.calls[1][0]).not.toMatch(/profile_extra|\.goal|\.abilities/);
  expect(cards?.agents[0]).toMatchObject({ uid: "role-a", name: "角色", bio: "短简介" });
  read.mockClear().mockResolvedValue([]); await builder.loadGenreCluster("genre-a");
  expect(read.mock.calls[1][0]).toContain("RETURN n ORDER BY");
});
