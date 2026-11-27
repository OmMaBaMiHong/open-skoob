import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DetectionHistoryStore,
  analyzePostWriteQuality,
  analyzeStory,
  countStoryLength,
  evaluateStoryQuality,
  fingerprintStoryStyle,
} from "../src/index.ts";

test("deterministic quality analysis measures length, paragraph drift, duplicate titles, fatigue, and style", () => {
  assert.deepEqual(countStoryLength("你好 world again"), { characters: 14, cjkCharacters: 2, words: 4 });
  const chapters = [
    { number: 1, title: "Echo", content: "Short.\n\nA much longer paragraph with repeated steady cadence and detail." },
    { number: 2, title: "Echo", content: "Another chapter with the same title.\n\nIt continues without relief." },
  ];
  const post = analyzePostWriteQuality(chapters[0]!.content);
  const analytics = analyzeStory(chapters);
  const evaluation = evaluateStoryQuality({ chapters, unresolvedHookCount: 8, staleHookCount: 3 });
  const style = fingerprintStoryStyle(chapters.map((chapter) => chapter.content).join("\n"));
  assert.ok(post.paragraphLengthDrift > 0);
  assert.deepEqual(analytics.duplicateTitles, ["Echo"]);
  assert.ok(analytics.longSpanFatigue > 0);
  assert.ok(evaluation.score < 100);
  assert.ok(style.averageSentenceLength > 0);
});

test("detection history persists and reloads by Story and chapter", async () => {
  const root = await mkdtemp(join(tmpdir(), "skoob-detection-"));
  try {
    const store = new DetectionHistoryStore(join(root, "history.json"));
    await store.append({ storyId: "demo", chapterNumber: 2, score: 0.42, provider: "fixture", detectedAt: "2026-07-21T00:00:00.000Z" });
    assert.deepEqual(await new DetectionHistoryStore(join(root, "history.json")).list("demo"), [{
      storyId: "demo", chapterNumber: 2, score: 0.42, provider: "fixture", detectedAt: "2026-07-21T00:00:00.000Z",
    }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
