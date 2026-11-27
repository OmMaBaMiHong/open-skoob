import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setCostRecorder, withCostContext } from "@skoob/core";
import { AgentMemorySessionStore, AgentSubtaskStore, costRecorder, createCostRun, requirePool } from "@skoob/core/db";
import { saveBook } from "@skoob/core/db";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "../test-helpers/pg-store.js";
import type { BookEvidencePort } from "../general-agent/book-evidence-reader.js";
import { acknowledgeBookDelegation, createBookDelegationTool } from "./book.js";
import { DelegationService } from "./service.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const usage = { input: 12, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 16 };
const servers: Server[] = []; const roots: string[] = []; const schemas: PgCatalogSchema[] = [];

afterEach(async () => {
  setCostRecorder(undefined);
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(accept => server.close(() => accept()));
  }
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  await Promise.all(schemas.splice(0).map(schema => schema.cleanup()));
});

function toolResult(result: Awaited<ReturnType<ReturnType<typeof createBookDelegationTool>["execute"]>>, toolCallId: string) {
  return { ...result, role: "toolResult" as const, toolName: "delegate_task", toolCallId, isError: false, timestamp: Date.now() };
}

it.runIf(hasCatalogDatabase)("resumes a book-chat task in a new message, revalidates scope, and replays the same continuation once", async () => {
  let responseMode: "partial" | "complete" = "partial";
  const requests: Array<{ messages: unknown[]; model: string }> = [];
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    const yielding = responseMode === "complete";
    const delta = yielding ? { role: "assistant", tool_calls: [{ index: 0, id: "final-yield", type: "function",
      function: { name: "yield", arguments: JSON.stringify({ data: "核对完成：第一章记载林舟第三日入城。" }) } }] }
      : { role: "assistant", content: "已读到第一章，仍需核对来源。" };
    const frame = (data: unknown, finish: string | null = null) => `data: ${JSON.stringify({ id: `physical-${requests.length}`,
      object: "chat.completion.chunk", model: "selected-model", choices: [{ index: 0, delta: data, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.totalTokens } } : {}) })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    // Length now auto-continues in PI. A stopped reply without yield is the
    // actual partial-report contract this continuation test exercises.
    res.end(frame(delta) + frame({}, yielding ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  });
  servers.push(server);
  await new Promise<void>(accept => server.listen(0, "127.0.0.1", accept));

  const schema = await createPgCatalogSchema("book-continuation"); schemas.push(schema);
  const ownerId = randomUUID(); const bookId = randomUUID(); await saveBook({ id: bookId, title: "雨城失忆录" }, ownerId);
  let story = "主角林舟，时间线以第一章为准。"; let chapter = "林舟第三日入城。";
  let bookTitle = "雨城失忆录"; let chapterTitle = "第一章"; let addedChapter = false; let addedStory = false;
  const port: BookEvidencePort = {
    book: vi.fn(async id => id === bookId ? ({ id, title: bookTitle, ownerUserId: ownerId, updatedAt: "revision-one" } as never) : null),
    chapters: vi.fn(async id => id === bookId ? [{ number: 1, title: chapterTitle, objectPath: "chapters/1.md", contentSha256: hash(chapter) }, ...(addedChapter ? [{ number: 2, title: "第二章", objectPath: "chapters/2.md", contentSha256: hash(chapter) }] : [])] as never : []),
    files: vi.fn(async id => id === bookId ? ["story/characters/林舟.md", ...(addedStory ? ["story/worldview.md"] : [])] : []),
    read: vi.fn(async (_id, path) => path.startsWith("story/") ? story : chapter),
    memory: vi.fn(async () => ({ facts: [] })),
  };
  const root = await mkdtemp(join(tmpdir(), "skoob-book-continuation-")); roots.push(root);
  const service = new DelegationService(new AgentSubtaskStore(requirePool()), root);
  const options = { ownerId, sessionId: randomUUID(), requestId: "first-message", bookId,
    context: "用户确认：保持都市悬疑设定，按现有正文核对人物时间线。",
    selected: { service: "selected", apiKey: "fixture-key", model: { id: "selected-model", api: "openai-completions" as const,
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, contextWindow: 32000, maxTokens: 1024 } },
    service, capabilities: [], assertActive: vi.fn(async () => {}), bookPort: port };
  const costRunId = await createCostRun({ slug: randomUUID(), title: "Book continuation fixture", ownerUserId: ownerId,
    sourceRevision: "fixed", workflowId: randomUUID(), chapterCount: 1, wordCount: chapter.length });
  setCostRecorder(costRecorder);

  const first = await withCostContext({ runId: costRunId }, () => createBookDelegationTool(options)
    .execute("first-call", { objective: "核对人物时间线" }, new AbortController().signal));
  expect(first.details.status).toBe("partial");
  const taskId = first.details.taskId as string;
  const initialTask = await service.result(ownerId, taskId);
  expect(initialTask.epoch).toBe(1);
  const firstRequests = requests.length;
  expect(initialTask.result?.nativeSessionRef).toMatch(/^omp-pg:/);
  expect((await new AgentMemorySessionStore(requirePool()).readCheckpoint(ownerId, initialTask.result!.nativeSessionRef!)).content)
    .toContain("保持都市悬疑设定");

  await expect(createBookDelegationTool(options).execute("same-message-another-call", { resumeTaskId: taskId }, new AbortController().signal))
    .rejects.toThrow("SUBTASK_CONTINUATION_NEW_MESSAGE_REQUIRED");
  const badSession = createBookDelegationTool({ ...options, sessionId: "other-session", requestId: "bad-session-message" });
  await expect(badSession.execute("bad-session-call", { resumeTaskId: taskId }, new AbortController().signal)).rejects.toThrow("SUBTASK_PARENT_MISMATCH");
  const badBook = createBookDelegationTool({ ...options, bookId: randomUUID(), requestId: "bad-book-message" });
  await expect(badBook.execute("bad-book-call", { resumeTaskId: taskId }, new AbortController().signal)).rejects.toThrow("SUBTASK_PARENT_MISMATCH");
  const badOwner = createBookDelegationTool({ ...options, ownerId: randomUUID(), requestId: "bad-owner-message" });
  await expect(badOwner.execute("bad-owner-call", { resumeTaskId: taskId }, new AbortController().signal)).rejects.toThrow("NOT_FOUND");
  // 稿子改过（书名/章节标题/正文/设定）不再硬拒：按原目标自动新开任务、以最新稿为准。
  const restarted: string[] = [];
  for (const field of ["book", "chapter"]) {
    if (field === "book") bookTitle = "改名后的作品"; else chapterTitle = "改名后的章节";
    const receipt = await createBookDelegationTool({ ...options, requestId: `changed-${field}-title` })
      .execute("changed-title-call", { resumeTaskId: taskId }, new AbortController().signal);
    restarted.push(receipt.details.taskId as string);
    bookTitle = "雨城失忆录"; chapterTitle = "第一章";
  }
  const originalChapter = chapter; chapter = "林舟第五日离城。";
  const changedSource = await createBookDelegationTool({ ...options, requestId: "changed-source-message" })
    .execute("changed-source-call", { resumeTaskId: taskId }, new AbortController().signal);
  restarted.push(changedSource.details.taskId as string);
  chapter = originalChapter;
  const originalStory = story; story = "设定文档已修改。";
  const changedStory = await createBookDelegationTool({ ...options, requestId: "changed-story-message" })
    .execute("changed-story-call", { resumeTaskId: taskId }, new AbortController().signal);
  restarted.push(changedStory.details.taskId as string);
  story = originalStory;
  for (const kind of ["chapter", "story"] as const) {
    addedChapter = kind === "chapter"; addedStory = kind === "story";
    const receipt = await createBookDelegationTool({ ...options, requestId: `added-${kind}` })
      .execute(`added-${kind}`, { resumeTaskId: taskId }, new AbortController().signal);
    expect(receipt.details.taskId).not.toBe(taskId);
    const fresh = await service.result(ownerId, receipt.details.taskId as string);
    expect(fresh.spec.context.evidence.some(item => item.ref.endsWith(kind === "chapter" ? ":chapter:2" : ":story/worldview.md"))).toBe(true);
    restarted.push(fresh.id);
    addedChapter = false; addedStory = false;
  }
  for (const freshId of restarted) {
    expect(freshId).not.toBe(taskId);
    expect((await service.result(ownerId, freshId)).spec.instruction).toBe("核对人物时间线");
  }
  expect((await service.result(ownerId, taskId)).epoch).toBe(1);
  const afterFallback = requests.length;
  expect(afterFallback).toBeGreaterThan(firstRequests);

  responseMode = "complete";
  const currentRequestId = "second-message"; const currentCallId = "second-call";
  const continuationOptions = { ...options, requestId: currentRequestId, context: "新消息：请继续上次未完成的资料核对。" };
  const resumed = await withCostContext({ runId: costRunId }, () => createBookDelegationTool(continuationOptions)
    .execute(currentCallId, { resumeTaskId: taskId }, new AbortController().signal));
  expect(resumed.details).toMatchObject({ taskId, status: "completed", executionEpoch: 2, continuationRef: expect.any(String) });
  const completedTask = await service.result(ownerId, taskId);
  expect(completedTask).toMatchObject({ attempt: initialTask.attempt, epoch: 2, rootBudgetId: initialTask.rootBudgetId, deliveryStage: "validated" });
  expect(requests).toHaveLength(afterFallback + 1);
  expect(JSON.stringify(requests.at(-1)?.messages)).toContain("保持都市悬疑设定");
  expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain("新消息：请继续");

  const staleOriginal = { ...first, details: { ...first.details, status: "completed" } };
  await expect(acknowledgeBookDelegation({ ...options, toolCallId: "first-call", toolName: "delegate_task",
    result: toolResult(staleOriginal, "first-call") })).rejects.toThrow("SUBTASK_CONTINUATION_MISMATCH");
  const accepted = { ...continuationOptions, toolCallId: currentCallId, toolName: "delegate_task", result: toolResult(resumed, currentCallId) };
  await acknowledgeBookDelegation(accepted); await acknowledgeBookDelegation(accepted);
  expect((await service.result(ownerId, taskId)).deliveryStage).toBe("consumed");

  const duplicate = await withCostContext({ runId: costRunId }, () => createBookDelegationTool(continuationOptions)
    .execute(currentCallId, { resumeTaskId: taskId }, new AbortController().signal));
  expect(duplicate.details).toEqual(resumed.details);
  expect(requests).toHaveLength(afterFallback + 1);
  expect((await service.result(ownerId, taskId)).epoch).toBe(2);
});
