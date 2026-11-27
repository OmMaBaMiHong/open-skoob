import { expect, it, vi } from "vitest";
import { createBookGraphCallbacks } from "./book-graph-callbacks.js";

function fixture(signal?: AbortSignal) {
  const graph = {
    getAgentRelations: vi.fn(async () => [{ uid: "a", source: "同名", direction: "out", relation: "KNOWS", target: "目标", targetUid: "b" }]),
    getAgentEvents: vi.fn(async () => [{ uid: "a", name: "同名", round: 2, action: "speak", content: "完整事件" }]),
    readAgentProfiles: vi.fn(async () => []),
    recordAgentActivity: vi.fn(async () => undefined),
    enhanceAgentProfile: vi.fn(async () => undefined),
    appendAgentMemory: vi.fn(async () => undefined),
    getGraphData: vi.fn(),
  };
  const callbacks = createBookGraphCallbacks({ readGraphId: async () => "own-book", getGraphBuilder: async () => graph as never }, {
    signal, runId: "run", participants: [{ agent_uid: "a", name: "同名" }, { agent_uid: "b", name: "目标" }],
  });
  return { graph, callbacks };
}

it("reads real event and relation ports once per round for current UID participants", async () => {
  const { graph, callbacks } = fixture();
  const [first, second] = await Promise.all([callbacks.graphReader("foreign-book", "同名", 2, "a"), callbacks.graphReader("foreign-book", "目标", 2, "b")]);
  expect(first).toContain("与 目标: KNOWS");
  expect(first).toContain("完整事件");
  expect(second).toContain("完整事件");
  expect(graph.getGraphData).not.toHaveBeenCalled();
  expect(graph.getAgentRelations).toHaveBeenCalledTimes(1);
  expect(graph.getAgentEvents).toHaveBeenCalledWith({ graphId: "own-book", agentUids: ["a", "b"], runId: "run", round: 2 });
});

it("saves the confirmed actor and target UIDs to the book from configuration", async () => {
  const { graph, callbacks } = fixture();
  await callbacks.graphRecorder({ graphId: "foreign-book", agentName: "同名", agentUid: "a", targets: ["目标"], actionType: "speak", content: "正文", round: 2 });
  expect(graph.recordAgentActivity).toHaveBeenCalledWith(expect.objectContaining({ graphId: "own-book", agentUid: "a", targetUids: ["b"] }));
  expect(graph.enhanceAgentProfile).toHaveBeenCalledWith("own-book", expect.objectContaining({ uid: "a" }));
  expect(graph.appendAgentMemory).toHaveBeenCalledWith("own-book", expect.objectContaining({ uid: "a" }));
});

it("stops all later graph and memory writes when pause arrives during the first write", async () => {
  const controller = new AbortController();
  const { graph, callbacks } = fixture(controller.signal);
  graph.recordAgentActivity.mockImplementation(async () => { controller.abort(); });
  await expect(callbacks.graphRecorder({ graphId: "own-book", agentName: "同名", agentUid: "a", actionType: "speak", content: "正文", round: 2 })).rejects.toMatchObject({ name: "AbortError" });
  expect(graph.enhanceAgentProfile).not.toHaveBeenCalled();
  expect(graph.appendAgentMemory).not.toHaveBeenCalled();
});

it("reports a real graph read failure rather than caching a successful empty result", async () => {
  const { graph, callbacks } = fixture();
  graph.getAgentEvents.mockRejectedValueOnce(new Error("graph unavailable"));
  await expect(callbacks.graphReader("own-book", "同名", 2, "a")).rejects.toThrow("graph unavailable");
  expect(await callbacks.graphReader("own-book", "同名", 2, "a")).toContain("完整事件");
});
