import assert from "node:assert/strict";
import test from "node:test";
import {
  InMemoryStoryRepository,
  StoryAlreadyExistsError,
  StoryService,
  createStory,
  resolveChapterReviewMode,
  resolveRevisionGate,
} from "../src/index.ts";

test("createStory applies Story defaults and preserves domain fields", () => {
  const story = createStory({
    id: "demo",
    title: "Demo Story",
    platform: "other",
    genre: "fantasy",
    fanficMode: "canon",
  }, "2026-07-21T00:00:00.000Z");

  assert.equal(story.id, "demo");
  assert.equal(story.status, "incubating");
  assert.equal(story.targetChapters, 200);
  assert.equal(story.chapterWordCount, 3000);
  assert.equal(story.fanficMode, "canon");
  assert.equal(story.createdAt, "2026-07-21T00:00:00.000Z");
});

test("StoryService creates, lists, and rejects duplicate Stories", async () => {
  const service = new StoryService(new InMemoryStoryRepository());
  const created = await service.create({ id: "demo", title: "Demo Story", genre: "fantasy" });

  assert.deepEqual(await service.get("demo"), created);
  assert.deepEqual(await service.list(), [created]);
  await assert.rejects(() => service.create({ id: "demo", title: "Duplicate" }), StoryAlreadyExistsError);
});

test("Story review settings use Story-level values before project defaults", () => {
  const story = createStory({ id: "demo", title: "Demo", writing: { reviewMode: "manual", revisionGate: "always" } });

  assert.equal(resolveChapterReviewMode(story, { reviewMode: "auto" }), "manual");
  assert.equal(resolveRevisionGate(story, { revisionGate: "strict" }), "always");
  assert.equal(resolveChapterReviewMode({ writing: undefined }, { reviewMode: "manual" }), "manual");
});
