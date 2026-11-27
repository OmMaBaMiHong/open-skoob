import { beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createChapterCheckpoints, type ChapterCheckpointOptions } from "../creation-loop/chapter-checkpoints.js";
import { __resetBookPersistence, getBookPersistence, type BookChapterRecord } from "../state/book-persistence.js";
import { applyChapterCommit, planChapterCommit, chapterSourceMaterials, planChapterFinalization, applyChapterFinalization } from "../creation-loop/chapter-checkpoints.js";
import { recordLlmCall } from "../llm/call-log.js";
import { WriterAgent } from "../agents/writer.js";

beforeEach(() => __resetBookPersistence());
const options = (): ChapterCheckpointOptions => ({ bookId: "book", workflowId: "wf", stepId: "chapter_write-2", chapterNumber: 2, generationRevision: "initial", attempt: 1, signal: new AbortController().signal, model: "current-model" });

it("retains a paid successful response on pause without publishing completion, then reuses it", async () => {
  const controller = new AbortController();
  const generate = vi.fn(async () => { controller.abort(new Error("paused")); return { content: "完整付费正文", usage: { tokens: 7, costUsd: 0 } }; });
  const first = createChapterCheckpoints({ ...options(), signal: controller.signal });
  await expect(first.stage("paid-stage", { prompt: "固定输入" }, generate, undefined, value => value.usage)).rejects.toThrow("paused");
  const resumed = createChapterCheckpoints({ ...options(), attempt: 2 });
  expect(await resumed.readCompleted("paid-stage")).toBeUndefined();
  expect((await resumed.stage("paid-stage", { prompt: "固定输入" }, generate)).value).toMatchObject({ content: "完整付费正文" });
  expect(generate).toHaveBeenCalledOnce();
  expect(resumed.currentUsage().tokens).toBe(0);
});

it("reconciles snapshot intent after a committed put but missing aggregate receipt, preserving later author edits", async () => {
  const persistence = getBookPersistence();
  const before = JSON.stringify([{ uid: "a_one", name: "甲", goal: "旧目标" }]);
  const intermediate = JSON.stringify([{ uid: "a_one", name: "甲", goal: "中间目标" }]);
  const content = JSON.stringify([{ uid: "a_one", name: "甲", goal: "新目标" }]);
  const checkpoints = createChapterCheckpoints(options());
  await checkpoints.appendFact("profile-snapshot-intent", { path: "story/tianyan/agent_cards.json", before, content: intermediate });
  await checkpoints.appendFact("profile-snapshot-intent", { path: "story/tianyan/agent_cards.json", before: intermediate, content });
  await persistence.putFile("book", "story/tianyan/agent_cards.json", content);
  const resumed = createChapterCheckpoints({ ...options(), attempt: 2 });
  expect((await chapterSourceMaterials("book", 2, resumed))["story/tianyan/agent_cards.json"]).toBe(before);
  await persistence.putFile("book", "story/tianyan/agent_cards.json", "作者后来改过的真实内容");
  expect((await chapterSourceMaterials("book", 2, resumed))["story/tianyan/agent_cards.json"]).toBe("作者后来改过的真实内容");
});

it("reuses a persisted result after rebuilding, retains source contents, and counts only newly completed usage", async () => {
  const generate = vi.fn().mockResolvedValue({ content: "完整正文", usage: { tokens: 5, costUsd: 0 } });
  const first = createChapterCheckpoints(options());
  const saved = await first.stage("writer", { prompt: "真实请求", source: "可恢复材料" }, generate, undefined, value => value.usage);
  expect(first.currentUsage().tokens).toBe(5);
  const onReuse = vi.fn();
  const resumed = createChapterCheckpoints({ ...options(), attempt: 2, model: "new-current-model", onReuse });
  expect(await resumed.stage("writer", { source: "可恢复材料", prompt: "真实请求" }, generate)).toEqual({ ...saved, reused: true });
  expect(generate).toHaveBeenCalledOnce(); expect(resumed.currentUsage().tokens).toBe(0);
  expect(onReuse).toHaveBeenCalledWith("writer", saved.record);
  const persisted = JSON.parse((await getBookPersistence().readFile("book", saved.record))!);
  expect(persisted.input.source).toBe("可恢复材料"); expect(persisted.provenance.model).toBe("current-model");
});

it("changed dependencies and explicit rejection revisions create separate immutable results", async () => {
  const generate = vi.fn().mockResolvedValue({ content: "正文" });
  const checkpoints = createChapterCheckpoints(options());
  const a = await checkpoints.stage("writer", { instruction: "第一人称" }, generate);
  const b = await checkpoints.stage("writer", { instruction: "第三人称" }, generate);
  const c = await createChapterCheckpoints({ ...options(), generationRevision: "rejected-event-id" }).stage("writer", { instruction: "第三人称" }, generate);
  expect(new Set([a.record, b.record, c.record]).size).toBe(3);
  expect(await getBookPersistence().readFile("book", a.record)).not.toBeNull(); expect(generate).toHaveBeenCalledTimes(3);
});

it.each([{ bookId: "another" }, { workflowId: "another" }, { chapterNumber: 3 }, { stepId: "chapter_write-3" }])("isolates scope %j", async scope => {
  const generate = vi.fn().mockResolvedValue({ content: "正文" });
  await createChapterCheckpoints(options()).stage("writer", {}, generate);
  await createChapterCheckpoints({ ...options(), ...scope }).stage("writer", {}, generate);
  expect(generate).toHaveBeenCalledTimes(2);
});

it("rejects corrupted hashes instead of treating a damaged output as successful", async () => {
  const saved = await createChapterCheckpoints(options()).stage("writer", {}, async () => ({ content: "原文" }));
  const persistence = getBookPersistence();
  const bytes = (await persistence.readFile("book", saved.record))!;
  await persistence.putFile("book", saved.record, bytes.replace("原文", "篡改"));
  await expect(createChapterCheckpoints(options()).stage("writer", {}, async () => ({ content: "新文" }))).rejects.toThrow("Corrupt");
});

it("recovers the immutable paid result after failed head publication without repeating generation", async () => {
  const persistence = getBookPersistence();
  let fail = true;
  const wrapped = { readFile: persistence.readFile, putFile: async (bookId: string, path: string, content: string) => { if (fail && path.endsWith("writer.json")) throw new Error("head unavailable"); await persistence.putFile(bookId, path, content); } };
  const generate = vi.fn().mockResolvedValue({ content: "正文" });
  await expect(createChapterCheckpoints({ ...options(), persistence: wrapped }).stage("writer", {}, generate)).rejects.toThrow("head unavailable");
  fail = false;
  const resumed = await createChapterCheckpoints({ ...options(), persistence: wrapped }).stage("writer", {}, generate);
  expect(resumed.reused).toBe(true); expect(generate).toHaveBeenCalledOnce();
});

it("checks the active attempt after generation and cannot publish a late result", async () => {
  let active = true;
  const assertActive = async () => { if (!active) throw new Error("lease lost"); };
  const checkpoints = createChapterCheckpoints({ ...options(), assertActive });
  await expect(checkpoints.stage("writer", {}, async () => { active = false; return { content: "迟到结果" }; })).rejects.toThrow("lease lost");
  const files = await getBookPersistence().listFiles("book");
  expect(files.some(path => path.includes("/facts/"))).toBe(true);
  expect(files.some(path => path.endsWith("/writer.json"))).toBe(false);
});

it("retains rejected paid output only as a fact, never a completed stage or partial stream success", async () => {
  const checkpoints = createChapterCheckpoints(options());
  await expect(checkpoints.stage("writer", {}, async () => { throw new Error("stream interrupted"); })).rejects.toThrow("stream interrupted");
  await expect(checkpoints.stage("audit", {}, async () => ({ parseFailed: true }), value => { if ((value as { parseFailed: boolean }).parseFailed) throw new Error("invalid audit"); return value; })).rejects.toThrow("invalid audit");
  const files = await getBookPersistence().listFiles("book");
  expect(files).toHaveLength(1);
  expect(files[0]).toContain("/facts/");
  expect(await checkpoints.readCompleted("audit")).toBeUndefined();
});

it("plans the real writer's truth targets without applying state or summary and can replay them without appending twice", async () => {
  const persistence = getBookPersistence();
  await persistence.putFile("book", "story/current_state.md", "旧状态");
  await persistence.putFile("book", "story/chapter_summaries.md", "| 1 | 前章 |\n");
  const writer = new WriterAgent({ projectRoot: "/tmp" } as never);
  const output = { chapterNumber: 2, title: "来信", content: "正文", updatedState: "新状态", updatedHooks: "新伏笔", updatedLedger: "数值", chapterSummary: "| 2 | 来信 |" } as never;
  const targets = await planChapterCommit("book", async () => {
    await writer.saveChapter("/tmp/books/book", output, true, "zh");
    await writer.saveNewTruthFiles("/tmp/books/book", output, "zh");
  });
  expect(await persistence.readFile("book", "story/current_state.md")).toBe("旧状态");
  expect(await persistence.readFile("book", "story/chapter_summaries.md")).toBe("| 1 | 前章 |\n");
  const assertActive = vi.fn().mockResolvedValue(undefined);
  await applyChapterCommit("book", targets, assertActive);
  await applyChapterCommit("book", targets, assertActive);
  expect(await persistence.readFile("book", "story/chapter_summaries.md")).toBe("| 1 | 前章 |\n| 2 | 来信 |\n");
  expect(await persistence.readFile("book", "story/current_state.md")).toBe("新状态");
  expect(assertActive).toHaveBeenCalled();
});

it("refuses an external edit and rejects a cancelled executor at each formal write boundary", async () => {
  const persistence = getBookPersistence();
  await persistence.putFile("book", "story/current_state.md", "旧状态");
  const targets = [{ path: "story/current_state.md", before: "旧状态", content: "结算状态" }];
  await persistence.putFile("book", "story/current_state.md", "作者新编辑");
  await expect(applyChapterCommit("book", targets, async () => {})).rejects.toThrow("conflict");
  expect(await persistence.readFile("book", "story/current_state.md")).toBe("作者新编辑");
  await expect(applyChapterCommit("book", targets, async () => { throw new Error("cancelled lease"); })).rejects.toThrow("cancelled lease");
});

it("captures authoritative chapter rows without formal writes and refuses changed review metadata", async () => {
  const persistence = getBookPersistence();
  const before = [{ meta: { number: 1, title: "前章", status: "confirmed" }, objectPath: "chapters/0001_前章.md", contentSha256: "original" }] as unknown as BookChapterRecord[];
  await persistence.saveChapters("book", before);
  const plan = await planChapterFinalization("book", async () => {
    await getBookPersistence().saveChapters("book", [{ ...before[0], meta: { number: 1, title: "前章", status: "ready-for-review" } }] as never);
    await getBookPersistence().putFile("book", "chapters/index.json", "frozen index");
  });
  expect(await persistence.listChapters("book")).toEqual(before);
  expect(await persistence.readFile("book", "chapters/index.json")).toBeNull();
  await persistence.saveChapters("book", [{ ...before[0], meta: { number: 1, title: "作者改标题", status: "confirmed" } }] as never);
  await expect(applyChapterFinalization("book", plan, async () => {})).rejects.toThrow("directory commit conflict");
  expect(await persistence.readFile("book", "chapters/index.json")).toBeNull();
});

it("replays historical file-only plans through finalization without requiring a new chapter target", async () => {
  const plan = { files: [{ path: "story/current_state.md", before: null, content: "历史结算" }] };
  await applyChapterFinalization("book", plan, async () => {});
  await applyChapterFinalization("book", plan, async () => {});
  expect(await getBookPersistence().readFile("book", "story/current_state.md")).toBe("历史结算");
});

it("reconciles only path/hash projection from its own partial body write, preserving exact metadata", async () => {
  const persistence = getBookPersistence();
  const before = [{ meta: { number: 2, title: "旧标题", status: "draft" }, objectPath: "chapters/0002_旧标题.md", contentSha256: "old hash" }] as unknown as BookChapterRecord[];
  const text = "# 新标题\n正文";
  const hash = createHash("sha256").update(text).digest("hex");
  const content = [{ meta: { number: 2, title: "新标题", status: "ready-for-review" }, objectPath: "chapters/0002_新标题.md", contentSha256: hash }] as unknown as BookChapterRecord[];
  // Production source-backed body writes update path/hash before the directory
  // metadata save. Simulate precisely that intermediate, not an external edit.
  await persistence.saveChapters("book", [{ ...before[0], objectPath: content[0].objectPath, contentSha256: hash }]);
  await persistence.putFile("book", content[0].objectPath, text);
  await applyChapterFinalization("book", { files: [{ path: content[0].objectPath, before: null, content: text }], chapters: { before, content } }, async () => {});
  expect(await persistence.listChapters("book")).toEqual(content);
});

it("keeps physically unknown usage separate from the business zero fallback", async () => {
  const saved = await createChapterCheckpoints(options()).stage("writer", {}, async () => {
    recordLlmCall({ service: "actual-service", model: "actual-model", status: "succeeded", startedAt: new Date(), durationMs: 1 });
    return { content: "正文", usage: { tokens: 0, costUsd: 0 } };
  }, undefined, value => value.usage);
  const persisted = JSON.parse((await getBookPersistence().readFile("book", saved.record))!);
  expect(persisted.usageStatus).toBe("unknown");
  expect(persisted.calls).toEqual([{ callId: persisted.callIds[0], service: "actual-service", model: "actual-model", status: "succeeded" }]);
  expect(persisted.calls[0].usage).toBeUndefined();
});

it("does not invalidate completed composition when only the derived chapter index changes", async () => {
  const persistence = getBookPersistence();
  await persistence.putFile("book", "chapters/0001_前章.md", "已确认前章");
  await persistence.putFile("book", "chapters/index.json", '[{"number":1}]');
  const generate = vi.fn().mockResolvedValue({ content: "编排结果" });
  const first = await chapterSourceMaterials("book", 2);
  await createChapterCheckpoints(options()).stage("compose", first, generate);
  await persistence.putFile("book", "chapters/index.json", '[{"number":1},{"number":2}]');
  const current = await chapterSourceMaterials("book", 2);
  const resumed = await createChapterCheckpoints({ ...options(), attempt: 2 }).stage("compose", current, generate);
  expect(resumed.reused).toBe(true);
  expect(generate).toHaveBeenCalledOnce();
  expect(current).not.toHaveProperty("chapters/index.json");
  expect(current["chapters/0001_前章.md"]).toBe("已确认前章");
});
