import assert from "node:assert/strict";
import test from "node:test";
import {
  createStoryAdaptationBrief,
  requestStoryCover,
  type StoryAdaptationPort,
} from "../src/index.ts";

test("cover remains pending without an adapter and video handoff is consumable by a sibling package", async () => {
  assert.deepEqual(await requestStoryCover(undefined, { storyId: "demo", title: "Signal City", prompt: "A radio tower at dawn" }), { status: "media_pending" });
  const consumed: string[] = [];
  const futureVideoAdapter: StoryAdaptationPort = {
    async adapt(input) { consumed.push(input.storyId, input.characters[0]!.name, input.beats[0]!); return { projectId: "video-1" }; },
  };
  const brief = createStoryAdaptationBrief({
    storyId: "demo", title: "Signal City",
    characters: [{ name: "Mara", description: "Guarded radio engineer" }],
    setting: "A city beneath a silent tower", beats: ["Mara hears the signal"],
    dialogue: ["The tower answered."], constraints: ["No invented canon facts"],
  });
  assert.deepEqual(await futureVideoAdapter.adapt(brief), { projectId: "video-1" });
  assert.deepEqual(consumed, ["demo", "Mara", "Mara hears the signal"]);
});
