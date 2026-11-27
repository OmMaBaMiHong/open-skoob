import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FileStoryGraphStore,
  applyStoryGraphDelta,
  buildPlayableStoryGraphHtml,
  createStoryGraphImageBriefs,
  enumerateStoryGraphPaths,
  evaluateStoryGraphEmotion,
  exportStoryGraphInk,
  exportStoryGraphJson,
  initStoryGraphVariables,
  reviewStoryGraph,
  validateStoryGraph,
  visibleStoryGraphChoices,
  type StoryGraph,
} from "../src/index.ts";

const graph: StoryGraph = {
  schemaVersion: 1,
  id: "signal-graph",
  storyId: "demo",
  title: "Signal City",
  variables: [{ name: "trust", type: "counter", default: 0, description: "Mara's trust" }],
  characters: [{ id: "mara", name: "Mara", role: "protagonist", motivation: "Find the signal" }],
  nodes: [
    { id: "start", title: "Tower", type: "start", scene: "A sealed tower", act: "", emotion: { valence: -0.2, arousal: 0.7 }, dialogue: [], choices: [
      { id: "listen", text: "Listen", targetNodeId: "truth", effects: [{ variable: "trust", operation: "add", value: 1 }] },
      { id: "leave", text: "Leave", targetNodeId: "end-bad", effects: [] },
    ] },
    { id: "truth", title: "Answer", type: "normal", scene: "The signal answers", act: "", emotion: { valence: 0.5, arousal: 0.8 }, dialogue: [], choices: [
      { id: "accept", text: "Accept", targetNodeId: "end-good", condition: { variable: "trust", operator: ">=", value: 1 }, effects: [] },
    ] },
    { id: "end-good", title: "Dawn", type: "ending", scene: "The city wakes", act: "", emotion: { valence: 0.9, arousal: 0.3 }, dialogue: [], choices: [] },
    { id: "end-bad", title: "Silence", type: "ending", scene: "The tower stays silent", act: "", emotion: { valence: -0.8, arousal: 0.2 }, dialogue: [], choices: [] },
  ],
  endings: [
    { id: "good", nodeId: "end-good", title: "Dawn", type: "good", description: "Connection restored" },
    { id: "bad", nodeId: "end-bad", title: "Silence", type: "bad", description: "Connection lost" },
  ],
};

test("Story Graph applies immutable deltas, validates paths, evaluates state, and exports playable artifacts", () => {
  const next = applyStoryGraphDelta(graph, { nodes: { upsert: [{ ...graph.nodes[1]!, title: "The Answer" }], remove: [] }, notes: ["title pass"] });
  assert.equal(graph.nodes[1]?.title, "Answer");
  assert.equal(next.nodes[1]?.title, "The Answer");
  assert.equal(validateStoryGraph(next).ok, true);
  assert.equal(reviewStoryGraph(next).issues.some((issue) => issue.code === "IMAGE_MISSING"), true);

  const variables = initStoryGraphVariables(next.variables);
  assert.deepEqual(visibleStoryGraphChoices(next.nodes[1]!, variables), []);
  const paths = enumerateStoryGraphPaths(next);
  assert.deepEqual(paths.paths.map((path) => path.endingId).sort(), ["bad", "good"]);
  assert.equal(evaluateStoryGraphEmotion(next).endingArcs.length, 2);
  assert.match(exportStoryGraphInk(next), /VAR trust = 0/);
  assert.match(buildPlayableStoryGraphHtml(next), /data-story-graph-player/);
  assert.deepEqual(JSON.parse(exportStoryGraphJson(next)).id, "signal-graph");
  assert.equal(createStoryGraphImageBriefs(next).length, 4);

  assert.throws(() => applyStoryGraphDelta(next, { endings: { upsert: [{ ...next.endings[0]!, nodeId: "missing" }], remove: [] }, notes: [] }), /missing node/);
  const broken: StoryGraph = { ...next, nodes: next.nodes.map((node) => node.id === "start" ? { ...node, choices: [{ ...node.choices[0]!, targetNodeId: "missing" }] } : node) };
  assert.equal(validateStoryGraph(broken).issues.some((issue) => issue.code === "BROKEN_LINK"), true);
});

test("Story Graph store records deltas and snapshots and can revert", async () => {
  const root = await mkdtemp(join(tmpdir(), "skoob-graph-"));
  const store = new FileStoryGraphStore(root);
  await store.create(graph);
  const revision = await store.applyDelta(graph.id, { nodes: { upsert: [{ ...graph.nodes[0]!, title: "Signal Tower" }], remove: [] }, notes: ["rename"] });
  assert.equal(revision.revision, 1);
  assert.equal((await store.get(graph.id))?.nodes[0]?.title, "Signal Tower");
  assert.deepEqual((await store.history(graph.id)).map((entry) => entry.notes[0]), ["rename"]);
  await store.revert(graph.id, 0);
  assert.equal((await new FileStoryGraphStore(root).get(graph.id))?.nodes[0]?.title, "Tower");
});
