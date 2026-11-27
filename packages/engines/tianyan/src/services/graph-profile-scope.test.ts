import { expect, it, vi } from "vitest";
import { GraphBuilderService } from "./graph-builder.js";

it("reads this book directly without the profile-field OR or a default identity cutoff", async () => {
  const executeRead = vi.fn(async () => [{ n: { properties: { graph_id: "book", name: "旧孤儿", entity_uid: "legacy" } }, nodeId: "orphan" }]);
  const graph = new GraphBuilderService({ executeRead } as never);
  const profiles = await graph.listAgentProfiles({ graphId: "book" });
  expect(profiles).toMatchObject([{ name: "旧孤儿", entityUid: "legacy", nodeId: "orphan" }]);
  expect(executeRead.mock.calls[0]?.[0]).toContain("MATCH (n:Entity {graph_id: $graphId})");
  expect(executeRead.mock.calls[0]?.[0]).not.toMatch(/\bOR\b|HAS_ENTITY|LIMIT 2000/u);
});

it("keeps the complete short identity directory across transport pages", async () => {
  const identities = Array.from({ length: 2057 }, (_, i) => ({ nodeId: String(i).padStart(5, "0"), graphId: "book", name: `实体${i}`, uid: `a${i}`, entityUid: `e${i}` }));
  const executeRead = vi.fn(async (_query: string, params: Record<string, unknown>) => identities.filter(row => row.nodeId > String(params.after)).slice(0, 128));
  const graph = new GraphBuilderService({ executeRead } as never);
  const result = await graph.listAgentIdentities({ graphId: "book" });
  expect(result).toHaveLength(2057);
  expect(result.at(-1)).toMatchObject({ uid: "a2056", entityUid: "e2056" });
  expect(executeRead.mock.calls.every(([query, params]) => query.includes("graph_id: $graphId") && !/profile_extra|n\.bio|n\.persona|HAS_ENTITY|\bOR\b/u.test(query) && params.graphId === "book")).toBe(true);
});

it("queries only the explicitly requested identity namespaces, with no empty-target full read", async () => {
  const executeRead = vi.fn(async (query: string) => [{ n: { graph_id: "book", name: "同名", agent_uid: query.includes("agent_uid") ? "roster" : undefined, entity_uid: query.includes("entity_uid") ? "legacy" : undefined }, nodeId: query.includes("agent_uid") ? "a" : "e" }]);
  const graph = new GraphBuilderService({ executeRead } as never);
  expect(await graph.readAgentProfiles({ graphId: "book", agentUids: [] })).toEqual([]);
  expect(executeRead).not.toHaveBeenCalled();
  const result = await graph.readAgentProfiles({ graphId: "book", agentUids: ["roster"], entityUids: ["legacy"] });
  expect(result).toHaveLength(2);
  expect(executeRead).toHaveBeenCalledTimes(2);
  expect(executeRead.mock.calls[0]?.[1]).toEqual({ graphId: "book", values: ["roster"] });
  expect(executeRead.mock.calls[1]?.[1]).toEqual({ graphId: "book", values: ["legacy"] });
  expect(executeRead.mock.calls.every(([query]) => !/\bOR\b|HAS_ENTITY|LIMIT/u.test(query))).toBe(true);
  expect(result[1]).toMatchObject({ entityUid: "legacy", uid: undefined });
});

it("resolves an id-only book root after the exact graph_id lookup before claiming an orphan", async () => {
  const executeRead = vi.fn(async (query: string) => {
    if (query.includes("g:Graph {graph_id:")) return [];
    if (query.includes("g:Graph {id:")) return [{ rootId: "legacy-root" }];
    if (query.includes("n.agent_uid = $uid")) return [];
    return [{ nodeId: "orphan", name: "旧角色", extra: "{}", refs: "[]" }];
  });
  const executeWrite = vi.fn(async () => ({ records: [{ get: () => "roster" }] }));
  const graph = new GraphBuilderService({ executeRead, executeWrite } as never);
  await graph.writeAgentProfileToGraph("book", { uid: "roster", name: "旧角色", bio: "变化" });
  expect(executeRead.mock.calls.some(([query]) => query.includes("g:Graph {id: $graphId}"))).toBe(true);
  expect(executeWrite.mock.calls[0]?.[1]).toMatchObject({ rootId: "legacy-root", nodeId: "orphan" });
  expect(executeWrite.mock.calls[0]?.[0]).toContain("elementId(g) = $rootId");
  expect(executeRead.mock.calls.every(([query]) => !/\bOR\b|HAS_ENTITY/u.test(query))).toBe(true);
});

it("replaces every explicitly changed profile field and preserves absent and user memory fields", async () => {
  const executeRead = vi.fn(async (query: string) => query.includes("g:Graph") ? [{ rootId: "root" }] : [{ nodeId: "node", uid: "roster", name: "角色" }]);
  const executeWrite = vi.fn(async () => ({ records: [{ get: () => "roster" }] }));
  const graph = new GraphBuilderService({ executeRead, executeWrite } as never);
  await graph.writeAgentProfileToGraph("book", { uid: "roster", name: "角色", replaceKnownFields: true, tier: "major", agentType: "specialist", plotWeight: 75, flowTags: [], bio: "" });
  const [query, params] = executeWrite.mock.calls[0]!;
  expect(params).toMatchObject({ bio: "", bioProvided: true, personaProvided: false, tierProvided: true, agentTypeProvided: true, plotWeightProvided: true, flowTagsProvided: true, flowTags: [] });
  for (const field of ["tier", "agentType", "plotWeight", "flowTags"]) expect(query).toContain(`$${field}Provided`);
  expect(query).not.toMatch(/n\.(?:memory|realm|skills)\s*=/u);
});

it("reads entity kind separately from the plot role and normalizes legacy entity aliases", async () => {
  const executeRead = vi.fn(async (query: string) => query.includes("AS graphId") ? [
    { nodeId: "explicit", name: "地点", kind: "Location", legacyKind: "supporting" },
    { nodeId: "legacy", name: "组织", legacyKind: "Organization" },
    { nodeId: "role-only", name: "旧配角", legacyKind: "supporting" },
  ] : [
    { n: { graph_id: "book", name: "地点", kind: "Location", type: "supporting", agentType: "supporting" }, nodeId: "explicit" },
    { n: { graph_id: "book", name: "组织", type: "Organization" }, nodeId: "legacy" },
    { n: { graph_id: "book", name: "旧配角", type: "supporting" }, nodeId: "role-only" },
  ]);
  const graph = new GraphBuilderService({ executeRead } as never);
  const profiles = await graph.readAgentProfiles({ graphId: "book", agentUids: ["a"] });
  expect(profiles.slice(0, 2)).toMatchObject([
    { name: "地点", kind: "location", agentType: "supporting" }, { name: "组织", kind: "organization" },
  ]);
  expect(profiles[2]?.kind).toBeUndefined();
  const identities = await graph.listAgentIdentities({ graphId: "book" });
  expect(identities.slice(0, 2)).toMatchObject([
    { name: "地点", kind: "location" }, { name: "组织", kind: "organization" },
  ]);
  expect(identities[2]?.kind).toBeUndefined();
});

it("projects an explicit entity kind without overwriting the graph ontology type with a plot role", async () => {
  const executeRead = vi.fn(async (query: string) => query.includes("g:Graph") ? [{ rootId: "root" }] : [{ nodeId: "node", uid: "roster", name: "实体" }]);
  const executeWrite = vi.fn(async () => ({ records: [{ get: () => "roster" }] }));
  const graph = new GraphBuilderService({ executeRead, executeWrite } as never);
  await graph.writeAgentProfileToGraph("book", { uid: "roster", name: "实体", kind: "Organization", agentType: "supporting", replaceKnownFields: true });
  const [query, params] = executeWrite.mock.calls[0]!;
  expect(params).toMatchObject({ kind: "organization", kindProvided: true, agentType: "supporting" });
  expect(query).toContain("n.kind = CASE");
  expect(query).toContain("WHEN NOT $kindProvided THEN n.kind");
  expect(query).not.toMatch(/n\.type\s*=/u);
  await graph.writeAgentProfileToGraph("book", { uid: "roster", name: "实体", bio: "新经历" });
  expect(executeWrite.mock.calls[1]?.[1]).toMatchObject({ kind: null, kindProvided: false });
});
