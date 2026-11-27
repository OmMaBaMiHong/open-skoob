import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FileChapterPipelinePersistence,
  FileFoundationPersistence,
  FileStoryRepository,
  StoryService,
  StoryStateStore,
  applyRuntimeStateDelta,
  createEmptyRuntimeState,
  storyDir,
} from "../src/index.ts";

test("file pipeline persistence stores foundation and commits chapter, state, and runtime artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "skoob-pipeline-persistence-"));
  try {
    await new StoryService(new FileStoryRepository(root)).create({
      id: "demo",
      title: "Signal City",
      language: "en",
      genre: "science-fiction",
    });
    const storyRoot = storyDir(root, "demo");
    const stateStore = new StoryStateStore(storyRoot);
    await stateStore.initialize("en");
    await new FileFoundationPersistence(root).save("demo", {
      storyFrame: "A city listens for vanished stations.",
      volumeMap: "Ten chapters follow the signal.",
      storyRules: "Facts persist.",
      roles: [{ name: "Mara", voice: "guarded" }],
      authorIntent: "Trust has a cost.",
      currentFocus: "Reach the tower.",
      initialHooks: ["Who sends the signal?"],
    });

    const state = applyRuntimeStateDelta({
      snapshot: createEmptyRuntimeState("en"),
      delta: {
        chapter: 1,
        currentStatePatch: { currentGoal: "Reach the tower" },
        hookOps: { upsert: [], mention: [], resolve: [], defer: [] },
        chapterSummary: {
          chapter: 1,
          title: "The Signal",
          characters: "Mara",
          events: "Mara hears the tower.",
          stateChanges: "The route is known.",
          hookActivity: "",
          mood: "urgent",
          chapterType: "opening",
        },
      },
    });
    const persistence = new FileChapterPipelinePersistence(root);
    await persistence.runExclusive!("demo", () => persistence.commit({
      storyId: "demo",
      chapter: {
        number: 1,
        title: "The Signal",
        content: "Mara heard the tower answer.",
        preWriteCheck: "ok",
        status: "ready-for-review",
        auditIssues: [],
      },
      state,
      artifacts: {
        plan: {
          intent: { chapter: 1, goal: "Reach the tower", mustKeep: [], mustAvoid: [], styleEmphasis: [] },
          memo: { chapter: 1, goal: "Reach the tower", isGoldenOpening: true, body: "Open in motion.", threadRefs: [] },
          plannerInputs: ["story/state"],
        },
        contextPackage: { chapter: 1, goal: "Reach the tower", selectedContext: [] },
        ruleStack: {
          layers: [{ id: "story", name: "Story", precedence: 1, scope: "story" }],
          sections: { hard: [], soft: [], diagnostic: [] },
          overrideEdges: [],
          activeOverrides: [],
        },
        trace: {
          chapter: 1,
          plannerInputs: ["story/state"],
          composerInputs: [],
          selectedSources: [],
          protectedSources: [],
          compressibleSources: [],
          tokenBudget: { budget: 1000, selected: 0 },
          notes: [],
        },
      },
    }));

    assert.equal((await persistence.loadState("demo")).manifest.lastAppliedChapter, 1);
    assert.match(await readFile(join(storyRoot, "chapters", "0001_The Signal.md"), "utf8"), /tower answer/);
    assert.equal(JSON.parse(await readFile(join(storyRoot, "chapters", "index.json"), "utf8"))[0].status, "ready-for-review");
    assert.equal(JSON.parse(await readFile(join(storyRoot, "story", "runtime", "chapter-0001.context.json"), "utf8")).goal, "Reach the tower");
    assert.match(await readFile(join(storyRoot, "story", "outline", "story_frame.md"), "utf8"), /vanished stations/);
    assert.match(await readFile(join(storyRoot, "story", "roles", "major", "mara.md"), "utf8"), /guarded/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
