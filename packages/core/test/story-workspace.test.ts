import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FileStoryRepository,
  StoryAlreadyExistsError,
  StoryProjectConfigSchema,
  StoryRepositoryNotFoundError,
  StoryService,
  withStoryMutationLock,
} from "../src/index.ts";

async function withTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "skoob-story-workspace-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("FileStoryRepository persists Stories under stories/<id>/story.json", async () => {
  await withTempRoot(async (root) => {
    const service = new StoryService(new FileStoryRepository(root));
    const created = await service.create({ id: "demo", title: "Demo Story", genre: "fantasy" });

    const reloaded = await new FileStoryRepository(root).get("demo");
    const persisted = JSON.parse(await readFile(join(root, "stories", "demo", "story.json"), "utf8")) as {
      readonly id: string;
    };

    assert.deepEqual(reloaded, created);
    assert.equal(persisted.id, "demo");
  });
});

test("FileStoryRepository validates IDs, rejects duplicates, and sorts Stories", async () => {
  await withTempRoot(async (root) => {
    const service = new StoryService(new FileStoryRepository(root));
    await service.create({ id: "zeta", title: "Zeta" });
    await service.create({ id: "alpha", title: "Alpha" });

    assert.deepEqual((await service.list()).map((story) => story.id), ["alpha", "zeta"]);
    await assert.rejects(() => service.create({ id: "alpha", title: "Duplicate" }), StoryAlreadyExistsError);

    for (const id of ["../escape", "/absolute", "nested/story", "nested\\story", ".", "..", "\0bad"]) {
      await assert.rejects(() => service.create({ id, title: "Unsafe" }), /Invalid Story ID/);
    }
  });
});

test("Story workspace mutation lock serializes work across repository instances", async () => {
  await withTempRoot(async (root) => {
    const events: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const firstCanFinish = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = withStoryMutationLock(root, "demo", async () => {
      events.push("first:start");
      await firstCanFinish;
      events.push("first:end");
    });
    const second = withStoryMutationLock(root, "demo", async () => {
      events.push("second:start");
      events.push("second:end");
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(events, ["first:start"]);
    releaseFirst?.();
    await Promise.all([first, second]);
    assert.deepEqual(events, ["first:start", "first:end", "second:start", "second:end"]);
  });
});

test("StoryService updates a persisted Story without changing its identity", async () => {
  await withTempRoot(async (root) => {
    const service = new StoryService(new FileStoryRepository(root));
    const created = await service.create({ id: "demo", title: "Before" });
    const updated = await service.update("demo", { title: "After", status: "active" });

    assert.equal(updated.id, created.id);
    assert.equal(updated.createdAt, created.createdAt);
    assert.equal(updated.title, "After");
    assert.equal(updated.status, "active");
    assert.deepEqual(await new FileStoryRepository(root).get("demo"), updated);
    await assert.rejects(() => service.update("missing", { title: "Nope" }), StoryRepositoryNotFoundError);
  });
});

test("StoryService deletes a persisted Story", async () => {
  await withTempRoot(async (root) => {
    const service = new StoryService(new FileStoryRepository(root));
    await service.create({ id: "demo", title: "Demo" });
    await service.delete("demo");

    assert.equal(await service.get("demo"), undefined);
    await assert.rejects(() => service.delete("demo"), StoryRepositoryNotFoundError);
  });
});

test("Story project config keeps model runtime configuration outside the domain", () => {
  const config = StoryProjectConfigSchema.parse({ name: "Demo", version: "0.1.0" });

  assert.equal(config.language, "zh");
  assert.equal(config.writing.reviewMode, "auto");
  assert.equal("llm" in config, false);
});
