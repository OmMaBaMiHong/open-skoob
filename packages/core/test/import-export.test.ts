import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FileStoryRepository,
  StoryBackupStore,
  StoryService,
  exportStoryEpub,
  exportStoryMarkdown,
  exportStoryText,
  ingestStoryMaterial,
  rebuildImportedStoryState,
  splitStoryChapters,
  storyConfigPath,
} from "../src/index.ts";

test("chapter ingestion recognizes multilingual headings, custom delimiters, resume markers, and provenance", async () => {
  assert.deepEqual(splitStoryChapters("序言\n第1章 起点\n甲\n第2回 转折\n乙").map((chapter) => chapter.title), ["起点", "转折"]);
  assert.deepEqual(splitStoryChapters("CHAPTER I: Dawn\nOne\nChapter 2 - Noon\nTwo").map((chapter) => chapter.number), [1, 2]);
  assert.deepEqual(splitStoryChapters("@@ Alpha\nA\n@@ Beta\nB", { delimiter: /^@@\s+(.+)$/gmu }).map((chapter) => chapter.title), ["Alpha", "Beta"]);
  assert.deepEqual(splitStoryChapters("第1章 A\na\n第2章 B\nb", { resumeFrom: 2 }).map((chapter) => chapter.number), [2]);

  const material = await ingestStoryMaterial({
    source: "notes.pdf",
    mediaType: "application/pdf",
    bytes: new TextEncoder().encode("fake-pdf"),
    extractor: {
      supports(mediaType) { return mediaType === "application/pdf"; },
      async extract() { return { title: "Research Notes", text: "A factual source.", sections: ["facts"] }; },
    },
    now: "2026-07-21T00:00:00.000Z",
  });
  assert.equal(material.provenance.source, "notes.pdf");
  assert.equal(material.provenance.mediaType, "application/pdf");
  assert.match(material.provenance.sha256, /^[a-f0-9]{64}$/u);
});

test("import rebuild creates a deterministic chapter index and structured state bootstrap", async () => {
  const root = await mkdtemp(join(tmpdir(), "skoob-import-rebuild-"));
  try {
    const stories = new StoryService(new FileStoryRepository(root));
    await stories.create({ id: "demo", title: "Imported", language: "en" });
    const chapters = join(root, "stories", "demo", "chapters");
    await mkdir(chapters, { recursive: true });
    await writeFile(join(chapters, "0002_Second.md"), "Second body");
    await writeFile(join(chapters, "0001_First.md"), "First body");

    const result = await rebuildImportedStoryState(root, "demo", "en");
    assert.deepEqual(result.index.map((entry) => entry.number), [1, 2]);
    assert.equal(result.state.manifest.lastAppliedChapter, 2);
    assert.deepEqual(result.state.chapterSummaries.rows.map((entry) => entry.title), ["First", "Second"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Story exports preserve metadata, approved-only order, and a valid EPUB container", () => {
  const input = {
    story: { id: "demo", title: "Signal City", author: "Skoob", language: "en" as const },
    approvedOnly: true,
    chapters: [
      { number: 2, title: "Second", content: "Two", status: "approved" as const },
      { number: 1, title: "First", content: "One", status: "approved" as const },
      { number: 3, title: "Draft", content: "Hidden", status: "drafted" as const },
    ],
  };
  const text = exportStoryText(input);
  const markdown = exportStoryMarkdown(input);
  const epub = exportStoryEpub(input);
  assert.ok(text.indexOf("First") < text.indexOf("Second"));
  assert.doesNotMatch(text, /Hidden/u);
  assert.match(markdown, /^# Signal City/mu);
  assert.equal(epub.subarray(0, 2).toString("ascii"), "PK");
  assert.match(epub.toString("latin1"), /application\/epub\+zip/u);
});

test("Story backups validate identity and snapshot the current workspace before restore", async () => {
  const root = await mkdtemp(join(tmpdir(), "skoob-backup-"));
  try {
    const stories = new StoryService(new FileStoryRepository(root));
    await stories.create({ id: "demo", title: "Before", language: "en" });
    const backups = new StoryBackupStore(root);
    const original = await backups.create("demo", "2026-07-21T01-00-00.000Z");
    await stories.update("demo", { title: "After" });
    const restored = await backups.restore("demo", original.id, "2026-07-21T02-00-00.000Z");
    assert.equal(JSON.parse(await readFile(storyConfigPath(root, "demo"), "utf8")).title, "Before");
    assert.equal(restored.preRestoreBackupId, "2026-07-21T02-00-00.000Z");
    assert.deepEqual((await backups.list("demo")).map((backup) => backup.id), [
      "2026-07-21T01-00-00.000Z",
      "2026-07-21T02-00-00.000Z",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
