import assert from "node:assert/strict";
import test from "node:test";
import {
  executeStoryTextModel,
  requestStoryCover,
  type StoryTextModel,
} from "../src/index.ts";

test("StoryTextModel contract validates requests and adapter responses", async () => {
  const requests: string[] = [];
  const model: StoryTextModel = {
    async complete(request) {
      requests.push(request.messages.at(-1)?.content ?? "");
      return { text: "chapter plan", usage: { inputTokens: 12, outputTokens: 3 } };
    },
  };

  const response = await executeStoryTextModel(model, {
    purpose: "planner",
    messages: [{ role: "user", content: "Plan chapter two" }],
    temperature: 0.7,
  });

  assert.deepEqual(requests, ["Plan chapter two"]);
  assert.equal(response.text, "chapter plan");
  await assert.rejects(() => executeStoryTextModel(model, { purpose: "", messages: [] }), /too_small/);
});

test("cover requests remain pending when no media adapter is installed", async () => {
  assert.deepEqual(await requestStoryCover(undefined, { storyId: "demo", title: "Demo", prompt: "A moonlit archive" }), {
    status: "media_pending",
  });

  const generated = await requestStoryCover({
    async generate() {
      return { mediaType: "image/png", path: "/tmp/demo.png" };
    },
  }, { storyId: "demo", title: "Demo", prompt: "A moonlit archive" });
  assert.equal(generated.status, "generated");
});
