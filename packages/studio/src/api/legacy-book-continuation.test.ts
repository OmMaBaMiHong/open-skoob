import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBookPersistence, setBookPersistence, __resetBookPersistence } from "@skoob/core";
import { __setS3ForTest, saveBook, readBook, pgBookLockBackend } from "@skoob/core/db";
import { fakeS3 } from "../../../core/src/__tests__/helpers/fake-s3.js";
import { createBookPersistence } from "./book-persistence-adapter.js";
import { readLegacyContinuation } from "./legacy-book-continuation.js";
import { createCreationLoopRuntime, writeConfirmedOutputsToStory } from "./creation-loop-routes.js";
import { runAsUser } from "./auth-context.js";

let root: string;
let bookId: string;
const userId = "continuation-test-owner";
const assets = {
  "story/author_intent.md": "【简介初稿】\nA real premise\n【题材】\n仙侠",
  "story/outline/story_frame.md": "Existing world",
  "story/book_rules.md": "Power always has a cost",
  "story/outline/volume_map.md": "Volume one covers chapters 1-45",
  "story/current_state.md": "State after chapter 2; not a blank seed",
  "story/emotional_arcs.md": "Real accumulated emotion",
  "story/pending_hooks.md": "H001 remains open",
  "story/chapter_summaries.md": "First two chapters already happened",
  "chapters/0001.md": "Chapter one manuscript",
  "chapters/0002.md": "Chapter two manuscript",
  "story/runtime/chapter-0002.plan.md": "Actual prior chapter plan",
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "book-continuation-"));
  bookId = `continuation-${crypto.randomUUID()}`;
  __setS3ForTest(fakeS3() as never);
  setBookPersistence(createBookPersistence());
  await saveBook({ id: bookId, title: "Existing book", genre: "仙侠", platform: "tomato", language: "zh", targetChapters: 500, chapterWordCount: 2000, status: "active" }, userId);
  const persistence = getBookPersistence();
  for (const [path, content] of Object.entries(assets)) await persistence.putFile(bookId, path, content);
  await persistence.saveChapters(bookId, [1, 2].map(number => ({ meta: { number, title: `Chapter ${number}`, status: "ready-for-review", wordCount: 2000 } as never, objectPath: `chapters/000${number}.md`, contentSha256: `hash-${number}` })));
});
afterEach(async () => { __setS3ForTest(null); __resetBookPersistence(); await rm(root, { recursive: true, force: true }); });
function runtime() {
  const called = vi.fn(async () => { throw new Error("Migration must not call a model"); });
  const make = () => createCreationLoopRuntime({ projectRoot: root,
    foundation: { generateWorldview: called, generateTitleSynopsis: called, generateOutline: called, generateCharacters: called } as never,
    cycleAgent: { generateCyclePlan: called, writeChapter: called } as never, broadcast: () => undefined,
    onAdopt: async (id, loop) => { const book = await readBook(id); await saveBook({ ...book!.config, creationLoop: loop }); },
  });
  return { ...make(), called, make };
}
describe("legacy workbench adoption", () => {
  it("imports unchanged files without a model, stops at chapter 2 review, resumes at plan 3, survives restart and repeated clicks", async () => {
    const rt = runtime();
    const adopt = () => runAsUser(userId, () => rt.app.request(`/api/v1/books/${bookId}/creation-loop/adopt`, { method: "POST", body: JSON.stringify({ service: "custom:deepseek", model: "chosen-model" }) }));
    const response = await adopt();
    expect(response.status, await response.clone().text()).toBe(200);
    const { loopId, snapshot } = await response.json();
    expect(snapshot.status).toBe("awaiting_review");
    expect(snapshot.currentStepId).toBe("chapter_write-2");
    expect(snapshot.steps.find((s: {id: string}) => s.id === "chapter_plan-3").status).toBe("pending");
    expect((await (await adopt()).json()).loopId).toBe(loopId);
    expect((await rt.make().service.status(loopId)).currentStepId).toBe("chapter_write-2");
    const confirmed = await rt.service.review(loopId, "chapter_write-2", { decision: "confirm" });
    expect(confirmed.steps.find(s => s.status === "pending")?.id).toBe("chapter_plan-3");
    await writeConfirmedOutputsToStory(root, bookId, confirmed);
    for (const [path, content] of Object.entries(assets)) expect(await getBookPersistence().readFile(bookId, path), path).toBe(content);
    expect(rt.called).not.toHaveBeenCalled();
    expect((await readBook(bookId))?.config.creationLoop).toMatchObject({ strategy: "fast", model: "chosen-model" });
  });
  it("rejects another owner and an active write lease", async () => {
    const rt = runtime();
    const url = `/api/v1/books/${bookId}/creation-loop/adopt`;
    expect((await runAsUser("other-user", () => rt.app.request(url, { method: "POST" }))).status).toBe(403);
    const lease = await pgBookLockBackend.acquire(bookId);
    try { expect((await runAsUser(userId, () => rt.app.request(url, { method: "POST" }))).status).toBe(409); }
    finally { await lease!.release(); }
    expect(rt.called).not.toHaveBeenCalled();
  });
  it("does not fabricate missing chapter text or incomplete foundations", async () => {
    const persistence = getBookPersistence();
    await persistence.deleteFile(bookId, "chapters/0002.md");
    await expect(readLegacyContinuation(bookId, "test-loop", persistence)).rejects.toThrow(/正文暂时读取失败/);
    await persistence.deleteFile(bookId, "story/outline/story_frame.md");
    await expect(readLegacyContinuation(bookId, "test-loop", persistence)).rejects.toThrow(/基础档案不完整/);
  });
});
