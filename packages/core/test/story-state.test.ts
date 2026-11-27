import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  StoryMemoryStore,
  StoryStateStore,
  applyRuntimeStateDelta,
  createEmptyRuntimeState,
} from "../src/index.ts";

async function withTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "skoob-story-state-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("runtime state delta applies immutably and preserves mention semantics", () => {
  const initial = createEmptyRuntimeState("zh");
  const afterUpsert = applyRuntimeStateDelta({
    snapshot: initial,
    delta: {
      chapter: 1,
      currentStatePatch: { currentLocation: "山门" },
      hookOps: {
        upsert: [{
          hookId: "hook-1",
          startChapter: 1,
          type: "mystery",
          status: "open",
          lastAdvancedChapter: 1,
          expectedPayoff: "揭示来历",
          notes: "玉佩发热",
        }],
        mention: [],
        resolve: [],
        defer: [],
      },
      chapterSummary: { chapter: 1, title: "入门", events: "抵达山门" },
    },
  });
  const afterMention = applyRuntimeStateDelta({
    snapshot: afterUpsert,
    delta: {
      chapter: 2,
      hookOps: { upsert: [], mention: ["hook-1"], resolve: [], defer: [] },
      chapterSummary: { chapter: 2, title: "试炼" },
    },
  });
  const afterResolve = applyRuntimeStateDelta({
    snapshot: afterMention,
    delta: {
      chapter: 3,
      hookOps: { upsert: [], mention: [], resolve: ["hook-1"], defer: [] },
      chapterSummary: { chapter: 3, title: "真相" },
    },
  });

  assert.equal(initial.manifest.lastAppliedChapter, 0);
  assert.equal(initial.hooks.hooks.length, 0);
  assert.equal(afterMention.hooks.hooks[0]?.lastAdvancedChapter, 1);
  assert.equal(afterResolve.hooks.hooks[0]?.status, "resolved");
  assert.equal(afterResolve.hooks.hooks[0]?.lastAdvancedChapter, 3);
  assert.equal(afterResolve.currentState.facts[0]?.object, "山门");
  assert.deepEqual(afterResolve.chapterSummaries.rows.map((row) => row.chapter), [1, 2, 3]);
  assert.throws(() => applyRuntimeStateDelta({
    snapshot: afterResolve,
    delta: { chapter: 3 },
  }), /goes backwards/);
});

test("StoryStateStore persists canonical state and readable projections", async () => {
  await withTempRoot(async (root) => {
    const storyRoot = join(root, "stories", "demo");
    const store = new StoryStateStore(storyRoot);
    await store.initialize("en");
    await store.apply({
      chapter: 1,
      currentStatePatch: { currentGoal: "Find the archive" },
      chapterSummary: { chapter: 1, title: "Arrival", events: "Reached the city" },
    });

    const reloaded = await new StoryStateStore(storyRoot).load();
    assert.equal(reloaded.manifest.lastAppliedChapter, 1);
    assert.match(await readFile(join(storyRoot, "story", "current_state.md"), "utf8"), /Find the archive/);
    assert.match(await readFile(join(storyRoot, "story", "chapter_summaries.md"), "utf8"), /Arrival/);
  });
});

test("StoryMemoryStore survives reopen and queries temporal facts", async () => {
  await withTempRoot(async (root) => {
    const storyRoot = join(root, "stories", "demo");
    const first = new StoryMemoryStore(storyRoot);
    first.replaceFacts([
      {
        subject: "Lin",
        predicate: "location",
        object: "harbor",
        validFromChapter: 1,
        validUntilChapter: 3,
        sourceChapter: 1,
      },
      {
        subject: "Lin",
        predicate: "location",
        object: "archive",
        validFromChapter: 3,
        validUntilChapter: null,
        sourceChapter: 3,
      },
    ]);
    first.close();

    const reopened = new StoryMemoryStore(storyRoot);
    assert.deepEqual(reopened.getFactsAt("Lin", 2).map((fact) => fact.object), ["harbor"]);
    assert.deepEqual(reopened.getFactsAt("Lin", 3).map((fact) => fact.object), ["archive"]);
    reopened.close();
  });
});
