import { expect, it, vi } from "vitest";
import { GraphBuilderService } from "./graph-builder.js";

it("scopes simulation activity, state and both relationship endpoints by this book and UID", async () => {
  const executeRead = vi.fn(async (query: string, params: Record<string, unknown>) => query.includes("g:Graph") ? [{ rootId: "root" }] : [{ nodeId: String(params.uid), uid: params.uid, name: params.uid === "actor" ? "同名" : "目标" }]);
  const executeWrite = vi.fn(async (_query: string, _params: Record<string, unknown>) => ({ records: [] }));
  const graph = new GraphBuilderService({ executeRead, executeWrite } as never);
  await graph.recordAgentActivity({ graphId: "own-book", agentUid: "actor", agentName: "同名", targetUids: ["target"], actionType: "speak", content: "原文", round: 3, entityState: { mood: "警觉" } });
  expect(executeWrite).toHaveBeenCalledTimes(3);
  for (const [query, params] of executeWrite.mock.calls) {
    expect(query).not.toMatch(/MERGE \([^)]*:Entity \{name:/u);
    expect(query).toContain("graph_id: $graphId");
    expect(params.graphId).toBe("own-book");
    expect(params.agentUid).toBe("actor");
  }
  const [relation, params] = executeWrite.mock.calls.find(([query]) => query.includes("INTERACTED_WITH"))!;
  expect(relation).toContain("agent_uid: $agentUid");
  expect(relation).toContain("agent_uid: $targetUid");
  expect(params.targetUid).toBe("target");
});

it("reads only current participants and requested run/round, retaining UID endpoints", async () => {
  const executeRead = vi.fn(async (query: string, _params: Record<string, unknown>) => query.includes("SimEvent")
    ? [{ uid: "a", name: "同名", round: 4, action: "speak", content: "完整对白", agentUid: "a", runId: "run", eventId: "event" }]
    : [{ uid: "a", source: "同名", targetUid: "b", target: "同名", rel: "KNOWS", direction: "out" }]);
  const graph = new GraphBuilderService({ executeRead } as never);
  const relations = await graph.getAgentRelations({ graphId: "book", agentUids: ["a"] });
  const events = await graph.getAgentEvents({ graphId: "book", agentUids: ["a"], runId: "run", throughRound: 4 });
  expect(relations).toMatchObject([{ uid: "a", targetUid: "b", target: "同名", direction: "out" }]);
  expect(events).toMatchObject([{ uid: "a", content: "完整对白", material: { character: { uid: "a" }, source: { runId: "run", round: 4 } } }]);
  expect(executeRead.mock.calls[1]?.[0]).toContain("e.run_id = $runId");
  expect(executeRead.mock.calls[1]?.[0]).toContain("e.round <= $throughRound");
  expect(executeRead.mock.calls.every(([query, params]) => query.includes("graph_id: $graphId") && query.includes("agent_uid") && params.graphId === "book")).toBe(true);
});

it("does not hide graph reader failures as a successful empty simulation", async () => {
  const executeRead = vi.fn(async () => { throw new Error("read unavailable"); });
  const graph = new GraphBuilderService({ executeRead } as never);
  await expect(graph.getNodeRelations("book", "角色")).rejects.toThrow("read unavailable");
  await expect(graph.getNodeEvents("book", "角色")).rejects.toThrow("read unavailable");
});

it("keeps existing event history and untouched growth when APOC is unavailable", async () => {
  const executeRead = vi.fn(async (query: string) => query.includes("RETURN n.growth_timeline")
    ? [{ timeline: '[{"phase":"旧阶段"}]', events: '["旧事件"]' }]
    : [{ nodeId: "own-node", uid: "a", name: "同名" }]);
  const executeWrite = vi.fn(async (_query: string, _params: Record<string, unknown>) => ({ records: [] }));
  executeWrite.mockRejectedValueOnce(new Error("Unknown function apoc.convert.fromJson"));
  const graph = new GraphBuilderService({ executeRead, executeWrite } as never);
  await graph.enhanceAgentProfile("book", { uid: "a", name: "同名", event: "新事件" });
  const [, params] = executeWrite.mock.calls[1]!;
  expect(params).toMatchObject({ graphId: "book", nodeId: "own-node", updates: { major_events: '["旧事件","新事件"]' } });
  expect(params.updates).not.toHaveProperty("growth_timeline");
  expect(executeWrite.mock.calls.every(([query]) => query.includes("elementId(n) = $nodeId"))).toBe(true);
});

it("does not begin a graph profile write after a pause during identity reads", async () => {
  const controller = new AbortController();
  const executeRead = vi.fn(async (query: string) => {
    controller.abort();
    return query.includes("g:Graph") ? [{ rootId: "root" }] : [{ nodeId: "own-node", uid: "a", name: "同名" }];
  });
  const executeWrite = vi.fn();
  const graph = new GraphBuilderService({ executeRead, executeWrite } as never);
  await expect(graph.writeAgentProfileToGraph("book", { uid: "a", name: "同名", bio: "已付费结果", signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(executeWrite).not.toHaveBeenCalled();
});
