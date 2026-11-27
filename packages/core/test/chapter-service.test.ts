import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ChapterService,
  FileStoryRepository,
  StoryService,
  StoryStateStore,
} from "../src/index.ts";

async function withStory(run: (root: string, chapters: ChapterService, state: StoryStateStore) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "skoob-chapters-"));
  try {
    await new StoryService(new FileStoryRepository(root)).create({ id: "demo", title: "Demo" });
    const storyRoot = join(root, "stories", "demo");
    const state = new StoryStateStore(storyRoot);
    await state.initialize("en");
    await run(root, new ChapterService(root), state);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("ChapterService persists chapters and review status", async () => {
  await withStory(async (root, chapters) => {
    const created = await chapters.create("demo", {
      number: 1,
      title: "Arrival",
      content: "The train reached the silent city.",
      now: "2026-07-21T00:00:00.000Z",
    });
    assert.equal(created.meta.status, "ready-for-review");
    assert.match(created.content, /silent city/);

    const approved = await chapters.setReviewStatus("demo", 1, "approved", "Looks good");
    assert.equal(approved.status, "approved");
    assert.equal(approved.reviewNote, "Looks good");

    const reloaded = new ChapterService(root);
    assert.deepEqual((await reloaded.list("demo")).map((chapter) => chapter.number), [1]);
    assert.equal((await reloaded.get("demo", 1))?.meta.status, "approved");
  });
});

test("ChapterService synchronizes word counts after manual edits", async () => {
  await withStory(async (root, chapters) => {
    const created = await chapters.create("demo", { number: 1, title: "Arrival", content: "one two" });
    await writeFile(created.path, "one two three four", "utf8");

    const result = await chapters.syncWordCounts("demo");
    assert.equal(result.changes[0]?.previousWordCount, 2);
    assert.equal(result.changes[0]?.wordCount, 4);
    assert.equal((await chapters.get("demo", 1))?.meta.wordCount, 4);
  });
});

test("ChapterService trashes only the latest chapter and restores its prior snapshot", async () => {
  await withStory(async (root, chapters, state) => {
    await state.createSnapshot(0);
    await chapters.create("demo", { number: 1, title: "Arrival", content: "chapter one" });
    await state.apply({ chapter: 1, chapterSummary: { chapter: 1, title: "Arrival" } });
    await state.createSnapshot(1);
    await chapters.create("demo", { number: 2, title: "Archive", content: "chapter two" });

    await assert.rejects(() => chapters.deleteLatest("demo", 1), /Only the latest chapter/);
    const deleted = await chapters.deleteLatest("demo", 2);

    assert.equal(deleted.deletedChapter, 2);
    assert.deepEqual((await chapters.list("demo")).map((chapter) => chapter.number), [1]);
    assert.equal((await state.load()).manifest.lastAppliedChapter, 1);
    assert.equal((await readdir(join(root, "stories", "demo", "chapters", ".trash"))).length, 1);
    assert.match(await readFile(deleted.trashedPath, "utf8"), /chapter two/);
  });
});
