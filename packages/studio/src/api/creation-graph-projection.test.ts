import { expect, it, vi } from "vitest";
import { projectCreationGraphOutput } from "./creation-graph-projection.js";

it("projects the relations already returned by creation without extracting text again", async () => {
  const graph = { projectStructuredRelations: vi.fn().mockResolvedValue({ processed: 1, pending: [] }) };
  await expect(projectCreationGraphOutput(graph, { graphId: "g1", output: {
    entities: [{ name: "林迟", type: "人物" }],
    relations: [{ from: "林迟", to: "杨间", type: "同伴", evidence: "结伴离开。" }],
  } })).resolves.toEqual({ processed: 1, pending: [] });
  expect(graph.projectStructuredRelations).toHaveBeenCalledWith("g1", expect.objectContaining({
    relations: [{ from: "林迟", to: "杨间", type: "同伴", evidence: "结伴离开。" }],
  }));
});

it("reports absent structured data without silently falling back to paid NER", async () => {
  const graph = { projectStructuredRelations: vi.fn() };
  await expect(projectCreationGraphOutput(graph, { graphId: "g1", output: { roles: [] } })).rejects.toThrow("未提供结构化关系");
  expect(graph.projectStructuredRelations).not.toHaveBeenCalled();
});

it("keeps valid relations when another item is malformed and reports remaining work", async () => {
  const graph = { projectStructuredRelations: vi.fn().mockResolvedValue({ processed: 1, pending: [] }) };
  await expect(projectCreationGraphOutput(graph, { graphId: "g1", output: { relations: [
    { from: "林迟", to: "杨间", type: "同伴" }, { from: "林迟" },
  ] } })).rejects.toThrow("第2条关系");
  expect(graph.projectStructuredRelations).toHaveBeenCalledWith("g1", expect.objectContaining({ relations: [{ from: "林迟", to: "杨间", type: "同伴" }] }));
});

it("reports unresolved identities without creating a second entity", async () => {
  const relation = { from: "林迟", to: "杨间", type: "同伴" };
  const graph = { projectStructuredRelations: vi.fn().mockResolvedValue({ processed: 0, pending: [relation] }) };
  await expect(projectCreationGraphOutput(graph, { graphId: "g1", output: { relations: [relation] } })).rejects.toThrow("关系端点");
});
