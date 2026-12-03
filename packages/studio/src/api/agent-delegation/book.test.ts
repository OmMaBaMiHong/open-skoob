import { createHash, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type, type ToolResultMessage } from "@earendil-works/pi-ai";
import { generalTextResult, withRequestThinkingOverride, type GeneralCapability, type SkoobNativeTaskReceipt } from "@skoob/core";
import { AgentSubtaskStore, requirePool, saveBook, bookMemorySourceRefForPath, type MemoryScope } from "@skoob/core/db";
import { describe, expect, it, vi } from "vitest";
import { createBookDelegationTool, acknowledgeBookDelegation } from "./book.js";
import { DelegationService, type DelegatedTaskHost } from "./service.js";
import type { NativeTaskInvocation } from "./task-executor.js";
import type { BookEvidencePort } from "../general-agent/book-evidence-reader.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const usage = { input: 10, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 14 };
const complete: SkoobNativeTaskReceipt = { status: "completed", output: "第三日入城，第五日离开。来源：第一章。", usage, finishReason: "toolUse" };

async function fixture(execute?: (input: NativeTaskInvocation) => Promise<SkoobNativeTaskReceipt>) {
  const ownerId = randomUUID(); const bookId = randomUUID();
  await saveBook({ id: bookId, title: "我的书" }, ownerId);
  const story = "主角林舟，时间线以正文为准。"; const chapter = "林舟第三日入城，第五日离开。";
  const port: BookEvidencePort = {
    book: vi.fn(async () => ({ id: bookId, title: "我的书", ownerUserId: ownerId, updatedAt: "revision-one" } as never)),
    chapters: vi.fn(async () => Array.from({ length: 60 }, (_, i) => ({ number: i + 1, title: `第${i + 1}章`, objectPath: `chapters/${i + 1}.md`, contentSha256: hash(chapter) } as never))),
    files: vi.fn(async () => ["story/characters/林舟.md", "book.json", "story/../secret.md"]),
    read: vi.fn(async (_id, path) => path.startsWith("story/") ? story : chapter),
    memory: vi.fn(async () => ({ facts: [{ subject: "林舟", source_chapter: 1 }] })),
  };
  function capability(name: string, effect: GeneralCapability["effect"] = "read"): GeneralCapability {
    return { available: true, effect, tool: { name, label: name, description: name, parameters: Type.Object({ query: Type.Optional(Type.String()) }), execute: vi.fn(async () => generalTextResult({ source: "https://example.test", text: "资料原文" })) } };
  }
  const capabilities = [capability("web_search"), capability("fetch_url"), capability("read"), capability("grep"), capability("ls"), capability("save_book", "private_write"), capability("delegate_task")];
  const run = vi.fn(execute ?? (async () => complete)); const store = new AgentSubtaskStore(requirePool());
  const service = new DelegationService(store, await mkdtemp(join(tmpdir(), "skoob-book-delegation-")), run);
  const options = { ownerId, sessionId: randomUUID(), requestId: randomUUID(), bookId, context: "用户已确认：都市悬疑，保留法医身份。",
    selected: { service: "gaotk", apiKey: "private-model-key", model: { id: "deepseek-flash", api: "openai-completions" as const, baseUrl: "https://fixture.invalid/v1", contextWindow: 32000, maxTokens: 4096 } },
    service, capabilities, assertActive: vi.fn(async () => {}), bookPort: port };
  return { options, port, chapter, story, capabilities, run, store, service };
}
function message(result: Awaited<ReturnType<ReturnType<typeof createBookDelegationTool>["execute"]>>, callId = "review-call"): ToolResultMessage {
  return { ...result, role: "toolResult", toolName: "delegate_task", toolCallId: callId, isError: false, timestamp: Date.now() };
}

async function acceptedMemory(f: Awaited<ReturnType<typeof fixture>>) {
  const scope: MemoryScope = { ownerId: f.options.ownerId, domain: "book", domainId: f.options.bookId, branchKey: "main" };
  const source = await f.service.memory.recordSource(scope, { commandKey: randomUUID(), sourceRef: bookMemorySourceRefForPath("chapters/1.md"),
    contentHash: hash(f.chapter), contentRef: `objects/${hash(f.chapter)}` });
  const audit = { actorId: "test-host", reason: "verified source", policyVersion: "test-v1" };
  const candidate = await f.service.memory.propose(scope, { commandKey: randomUUID(), logicalKey: "林舟时间线", kind: "summary",
    content: "林舟第三日入城，第五日离开；以第一章为准。", expectedRevision: null,
    evidence: [{ type: "source", sourceRef: source.sourceRef, revisionId: source.revisionId, contentHash: source.contentHash! }], audit });
  await f.service.memory.accept(scope, { commandKey: randomUUID(), revisionId: candidate.revisionId, audit });
  return { scope, source, candidate, audit };
}

describe("book chat delegation", () => {
  it("runs from the original tool with full saved-book scope and only scoped read/public tools", async () => {
    const f = await fixture(); const onUpdate = vi.fn();
    f.run.mockImplementationOnce(async input => {
      expect(input.request.model).toEqual({ ...f.options.selected.model, requestOptions: {
        thinkingLevel: "off", payloadPatch: { thinking: { type: "disabled" } },
      } });
      expect(input.apiKey).toBe(f.options.selected.apiKey);
      expect(input.service).toBe("gaotk");
      expect(input.request.context).toContain(f.options.context);
      expect(input.request.tools.map(tool => tool.name).sort()).toEqual(["skoob_fetch_url", "skoob_read_book", "skoob_read_chapter", "skoob_read_story", "skoob_search_memory", "skoob_web_search"]);
      expect(input.request.contextPacket?.memory).toBeUndefined();
      const chapter = await input.invoke("child-read", "skoob_read_chapter", { chapter: 1 }, input.signal);
      expect(chapter).toMatchObject({ details: { chapter: 1, text: f.chapter } });
      await input.invoke("last-chapter", "skoob_read_chapter", { chapter: 60 }, input.signal);
      await input.onEvent?.({ protocolVersion: 1, taskId: input.request.taskId, attempt: 1, sequence: 1, type: "progress", status: "completed", currentTool: "/private/internal-path", requests: 2, tokens: 10 });
      return complete;
    });
    const result = await withRequestThinkingOverride(false, () => createBookDelegationTool(f.options)
      .execute("review-call", { objective: "核对人物时间线" }, new AbortController().signal, onUpdate));
    await f.run.mock.results[0]?.value;
    expect(result.details).toMatchObject({ status: "completed", result: complete.output, usage: [usage] });
    const task = await f.store.read(f.options.ownerId, result.details.taskId);
    expect(task.spec.parent).toEqual({ kind: "book-chat", sessionId: f.options.sessionId, messageId: f.options.requestId, stepKey: "review-call" });
    expect(task.spec.context.evidence).toHaveLength(61);
    expect(task.spec.context.chapterRange).toEqual({ start: 1, end: 60 });
    expect(task.deliveryStage).toBe("validated");
    expect(JSON.stringify(onUpdate.mock.calls)).not.toContain("/private/internal-path");
    expect(JSON.stringify(result)).not.toContain("private-model-key");
    expect(JSON.stringify(result)).not.toContain("nativeSessionRef");
    for (const capability of f.capabilities.filter(cap => !["web_search", "fetch_url"].includes(cap.tool.name))) expect(capability.tool.execute).not.toHaveBeenCalled();
  });

  it("freezes story and memory reads, while canonical chapters reject changed revisions", async () => {
    const f = await fixture();
    f.run.mockImplementationOnce(async input => {
      vi.mocked(f.port.read).mockResolvedValue("changed after delegation started");
      expect(await input.invoke("story-1", "skoob_read_story", { path: "story/characters/林舟.md" }, input.signal)).toMatchObject({ details: { text: f.story } });
      const first = await input.invoke("memory-1", "skoob_search_memory", { query: "林舟" }, input.signal);
      vi.mocked(f.port.memory).mockResolvedValue({ facts: [{ subject: "changed" }] });
      expect(await input.invoke("memory-2", "skoob_search_memory", { query: "林舟" }, input.signal)).toEqual(first);
      await expect(input.invoke("chapter", "skoob_read_chapter", { chapter: 1 }, input.signal)).rejects.toMatchObject({ code: "RESOURCE_REVISION_CHANGED" });
      return complete;
    });
    await createBookDelegationTool(f.options).execute("review-call", { objective: "核对人物" }, new AbortController().signal);
    expect(f.port.memory).toHaveBeenCalledExactlyOnceWith(f.options.bookId, 60, "林舟");
  });

  it("refuses a foreign book before source reads or model execution and rechecks ownership", async () => {
    const f = await fixture();
    await expect(createBookDelegationTool({ ...f.options, ownerId: randomUUID() }).execute("review-call", { objective: "查看另一人的书" }, new AbortController().signal)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(f.port.chapters).not.toHaveBeenCalled(); expect(f.run).not.toHaveBeenCalled();
    f.run.mockImplementationOnce(async input => {
      vi.mocked(f.port.book).mockResolvedValue(null);
      await expect(input.invoke("reader", "skoob_read_book", {}, input.signal)).rejects.toMatchObject({ code: "NOT_FOUND" });
      return complete;
    });
    await expect(createBookDelegationTool(f.options).execute("review-call", { objective: "核对当前书" }, new AbortController().signal)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("offers public research without a book, preserving original public-tool arguments", async () => {
    const f = await fixture();
    f.run.mockImplementationOnce(async input => {
      expect(input.request.tools.map(tool => tool.name).sort()).toEqual(["skoob_fetch_url", "skoob_web_search"]);
      await input.invoke("search", "skoob_web_search", { query: "明代典籍" }, input.signal);
      return complete;
    });
    await createBookDelegationTool({ ...f.options, bookId: undefined }).execute("research-call", { objective: "查找公开资料" }, new AbortController().signal);
    expect(f.port.book).not.toHaveBeenCalled();
    expect(f.capabilities[0]!.tool.execute).toHaveBeenCalledWith("search", { query: "明代典籍" }, expect.any(AbortSignal));
  });

  it("pins user context into the digest and reuses identical logical calls without paying again", async () => {
    const f = await fixture(); const tool = createBookDelegationTool(f.options); const signal = new AbortController().signal;
    const first = await tool.execute("review-call", { objective: "核对人物" }, signal);
    const again = await tool.execute("review-call", { objective: "核对人物" }, signal);
    expect(again.details).toEqual(first.details); expect(f.run).toHaveBeenCalledTimes(1);
    const changed = await createBookDelegationTool({ ...f.options, context: "用户改为历史题材" }).execute("review-call", { objective: "核对人物" }, signal);
    expect(changed.details.inputDigest).not.toBe(first.details.inputDigest);
  });

  it("does not convert empty output into completion, and forwards cancellation without canonical writes", async () => {
    const f = await fixture(async () => ({ ...complete, output: "   " }));
    const empty = await createBookDelegationTool(f.options).execute("empty", { objective: "核对人物" }, new AbortController().signal);
    expect(empty.details.status).toBe("partial");
    const controller = new AbortController();
    f.run.mockImplementationOnce(async input => {
      await new Promise<void>(resolve => { input.signal.addEventListener("abort", () => resolve(), { once: true }); controller.abort(); });
      return complete;
    });
    const stopped = await createBookDelegationTool(f.options).execute("cancelled", { objective: "核对人物" }, controller.signal);
    expect(stopped.details.status).toBe("cancelled");
    expect(stopped.details.result).toBe(complete.output);
  });

  it("acknowledges only the completed result after the original parent transcript callback", async () => {
    const f = await fixture();
    const result = await createBookDelegationTool(f.options).execute("review-call", { objective: "核对人物" }, new AbortController().signal);
    const input = { ...f.options, toolCallId: "review-call", toolName: "delegate_task", result: message(result) };
    expect((await f.store.read(f.options.ownerId, result.details.taskId)).deliveryStage).toBe("validated");
    await expect(acknowledgeBookDelegation({ ...input, requestId: "wrong-request" })).rejects.toThrow("SUBTASK_PARENT_MISMATCH");
    await expect(acknowledgeBookDelegation({ ...input, sessionId: "wrong-session" })).rejects.toThrow("SUBTASK_PARENT_MISMATCH");
    await expect(acknowledgeBookDelegation({ ...input, ownerId: randomUUID() })).rejects.toThrow("NOT_FOUND");
    await acknowledgeBookDelegation({ ...input, toolName: "save_book" });
    expect((await f.store.read(f.options.ownerId, result.details.taskId)).deliveryStage).toBe("validated");
    await acknowledgeBookDelegation(input); await acknowledgeBookDelegation(input);
    const task = await f.store.read(f.options.ownerId, result.details.taskId);
    expect(task.deliveryStage).toBe("consumed");
    expect(task.consumerRef).toContain(f.options.requestId);
  });

  it.each(["unchanged", "parameters", "model-service"])("resumes with current %s selection after unrelated accepted memory is added", async selection => {
    const f = await fixture();
    const memory = await acceptedMemory(f);
    const first = await createBookDelegationTool(f.options).execute("review-call", { objective: "核对人物时间线" }, new AbortController().signal);
    const original = await f.store.read(f.options.ownerId, first.details.taskId);
    const added = await f.service.memory.propose(memory.scope, { commandKey: randomUUID(), logicalKey: "另一个人物的资料", kind: "summary",
      content: "另一位配角的独立资料，不改变林舟时间线。", expectedRevision: null,
      evidence: [{ type: "source", sourceRef: memory.source.sourceRef, revisionId: memory.source.revisionId, contentHash: memory.source.contentHash! }], audit: memory.audit });
    await f.service.memory.accept(memory.scope, { commandKey: randomUUID(), revisionId: added.revisionId, audit: memory.audit });
    const selected = selection === "unchanged" ? f.options.selected : {
      ...f.options.selected, service: selection === "model-service" ? "current-service" : f.options.selected.service,
      model: { ...f.options.selected.model, ...(selection === "model-service" ? { id: "current-model" } : { maxTokens: 2048 }) },
    };
    const checkpoint = "session-pg:sealed-book-checkpoint";
    const partial = { ...original, status: "partial" as const, epoch: 1,
      result: { ...(original.result!), status: "partial" as const, nativeSessionRef: checkpoint } };
    const completed = { ...partial, status: "completed" as const, epoch: 2,
      result: { ...partial.result, status: "completed" as const, value: "續跑後完成，仍按第一章核對。", usage: [usage], nativeSessionRef: "session-pg:resumed-checkpoint" } };
    vi.spyOn(f.service, "result").mockResolvedValueOnce(partial).mockResolvedValue(completed);
    const resume = vi.fn(async () => ({ taskId: original.id, inputDigest: original.spec.inputDigest, manifestId: original.spec.context.id,
      status: "completed" as const, resultRef: `subtask:${original.id}:1`, evidenceRefs: [], missing: [],
      nativeSessionRef: "session-pg:resumed-checkpoint", usageRef: `subtask:${original.id}:1:usage`, finishReason: "toolUse",
      continuationRef: "continuation-ref-2", executionEpoch: 2 }));
    let boundHost: unknown;
    vi.spyOn(f.service, "bind").mockImplementation(host => {
      boundHost = host;
      return { resume } as never;
    });

    const resumed = await createBookDelegationTool({ ...f.options, selected, requestId: "next-message", context: "用户这轮只说继续原资料核对。" })
      .execute("next-call", { resumeTaskId: original.id }, new AbortController().signal);

    expect(resume).toHaveBeenCalledExactlyOnceWith(original.spec, checkpoint, expect.any(AbortSignal));
    expect(boundHost).toMatchObject({ continuationParent: { kind: "book-chat", sessionId: f.options.sessionId,
      messageId: "next-message", stepKey: "next-call" } });
    expect(boundHost).toMatchObject({ context: original.contextPacket?.protectedInput.content,
      service: selected.service, model: { id: selected.model.id, maxTokens: selected.model.maxTokens }, memory: original.contextPacket!.memory });
    expect(original.contextPacket!.memory!.entries).toHaveLength(1);
    const recalled = await (boundHost as DelegatedTaskHost).invoke("resume-memory", "skoob_memory_search", {}, new AbortController().signal) as { details: { items: unknown[] } };
    expect(recalled.details.items).toHaveLength(1);
    expect(JSON.stringify(recalled)).not.toContain(added.revisionId);
    expect(resumed.details).toMatchObject({ taskId: original.id, status: "completed", result: completed.result.value,
      inputDigest: original.spec.inputDigest, continuationRef: "continuation-ref-2", executionEpoch: 2 });
    expect((await f.store.read(f.options.ownerId, original.id)).spec).toEqual(original.spec);
  });

  it.each([
    ["session", (options: Awaited<ReturnType<typeof fixture>>["options"]) => ({ ...options, sessionId: "other-session" })],
    ["book", (options: Awaited<ReturnType<typeof fixture>>["options"]) => ({ ...options, bookId: "other-book" })],
    ["owner", (options: Awaited<ReturnType<typeof fixture>>["options"]) => ({ ...options, ownerId: "other-owner" })],
  ] as const)("rejects a continuation from another %s", async (_scope, changeOptions) => {
    const f = await fixture();
    const first = await createBookDelegationTool(f.options).execute("review-call", { objective: "核对人物" }, new AbortController().signal);
    const resume = vi.fn();
    vi.spyOn(f.service, "bind").mockReturnValue({ resume } as never);
    await expect(createBookDelegationTool(changeOptions(f.options)).execute("next-call", { resumeTaskId: first.details.taskId }, new AbortController().signal)).rejects.toThrow();
    expect(resume).not.toHaveBeenCalled();
  });

  it("rebuilds changed chapter scope using the original objective without altering the old task", async () => {
    const f = await fixture();
    const first = await createBookDelegationTool(f.options).execute("review-call", { objective: "核对人物" }, new AbortController().signal);
    const original = await f.store.read(f.options.ownerId, first.details.taskId);
    await requirePool().query("UPDATE agent_subtasks SET status='partial' WHERE slug=$1", [original.id]);
    vi.mocked(f.port.chapters).mockResolvedValue(Array.from({ length: 60 }, (_, i) => ({ number: i + 1,
      title: `第${i + 1}章`, objectPath: `chapters/${i + 1}.md`, contentSha256: i === 0 ? hash("章节已修改") : hash(f.chapter) } as never)));
    const fresh = await createBookDelegationTool({ ...f.options, requestId: "next-message" })
      .execute("next-call", { resumeTaskId: original.id }, new AbortController().signal);
    expect(fresh.details.taskId).not.toBe(original.id);
    expect(f.run).toHaveBeenCalledTimes(2);
    const task = await f.store.read(f.options.ownerId, fresh.details.taskId);
    expect(task.spec.instruction).toBe(original.spec.instruction);
    expect(task.spec.context.evidence.find(item => item.ref.endsWith(":chapter:1"))?.revision).toBe(hash("章节已修改"));
    expect(await f.store.read(f.options.ownerId, original.id)).toMatchObject({ status: "partial", epoch: 1, spec: original.spec });
  });

  it("continues with the original binding and unavailable optional memory when its snapshot is stale", async () => {
    const f = await fixture(); const memory = await acceptedMemory(f);
    const first = await createBookDelegationTool(f.options).execute("review-call", { objective: "核对人物" }, new AbortController().signal);
    const original = await f.store.read(f.options.ownerId, first.details.taskId);
    const partial = { ...original, status: "partial" as const, epoch: 1,
      result: { ...(original.result!), status: "partial" as const, nativeSessionRef: "session-pg:sealed-book-checkpoint" } };
    const completed = { ...original, epoch: 2 };
    vi.spyOn(f.service, "result").mockResolvedValueOnce(partial).mockResolvedValue(completed);
    const resume = vi.fn(async () => ({ taskId: original.id, inputDigest: original.spec.inputDigest,
      manifestId: original.spec.context.id, status: "completed", resultRef: `subtask:${original.id}:1`,
      evidenceRefs: [], missing: [], usageRef: `subtask:${original.id}:1:usage`, finishReason: "toolUse",
      continuationRef: "continued-without-memory", executionEpoch: 2 }));
    let boundHost: DelegatedTaskHost | undefined;
    vi.spyOn(f.service, "bind").mockImplementation(host => { boundHost = host; return { resume } as never; });
    await f.service.memory.recordSource(memory.scope, { commandKey: randomUUID(), sourceRef: memory.source.sourceRef,
      contentHash: null, contentRef: null });

    const result = await createBookDelegationTool({ ...f.options, requestId: "next-message" })
      .execute("next-call", { resumeTaskId: original.id }, new AbortController().signal);
    expect(result.details.status).toBe("completed");
    expect(resume).toHaveBeenCalledExactlyOnceWith(original.spec, partial.result.nativeSessionRef, expect.any(AbortSignal));
    expect(boundHost?.memory?.digest).toBe(original.contextPacket?.memory?.digest);
    const recalled = await boundHost!.invoke("new-read", "skoob_memory_search", {}, new AbortController().signal);
    expect(recalled).toMatchObject({ details: { items: [], retrieval: { unavailable: true } } });
  });

  it("rejects the original completed receipt after a later execution epoch", async () => {
    const f = await fixture();
    const first = await createBookDelegationTool(f.options).execute("review-call", { objective: "核对人物" }, new AbortController().signal);
    const original = await f.store.read(f.options.ownerId, first.details.taskId);
    vi.spyOn(f.service, "result").mockResolvedValue({ ...original, epoch: 2 });
    await expect(acknowledgeBookDelegation({ ...f.options, toolCallId: "review-call", toolName: "delegate_task", result: message(first) }))
      .rejects.toThrow("SUBTASK_CONTINUATION_MISMATCH");
  });

  it("automatically offers the same PG memory snapshot through the original book tool and ledger", async () => {
    const f = await fixture(); const memory = await acceptedMemory(f);
    f.run.mockImplementationOnce(async input => {
      const packet = input.request.contextPacket!;
      expect(packet.memory?.entries).toEqual([{ logicalKey: memory.candidate.logicalKey, revisionId: memory.candidate.revisionId, contentHash: hash("林舟第三日入城，第五日离开；以第一章为准。") }]);
      expect(JSON.parse(input.request.context!).conversationContext).toBe(f.options.context);
      const list = await input.invoke("memory-directory", "skoob_memory_search", { query: "林舟" }, input.signal);
      expect(list).toMatchObject({ details: { snapshotDigest: packet.memory?.digest, items: [{ revisionId: memory.candidate.revisionId, brief: expect.stringContaining("第三日") }] } });
      expect(await input.invoke("memory-detail", "skoob_memory_read", { revisionId: memory.candidate.revisionId }, input.signal))
        .toMatchObject({ details: { snapshotDigest: packet.memory?.digest, content: expect.stringContaining("以第一章为准"), evidence: [expect.objectContaining({ sourceRef: memory.source.sourceRef })] } });
      // Same call identity replays the original ledger result; no second body is fetched.
      expect(await input.invoke("memory-directory", "skoob_memory_search", { query: "林舟" }, input.signal)).toEqual(list);
      return complete;
    });
    const result = await createBookDelegationTool(f.options).execute("review-call", { objective: "核对人物" }, new AbortController().signal);
    expect(result.details.status).toBe("completed");
    const task = await f.store.read(f.options.ownerId, result.details.taskId);
    expect(task.contextPacket?.memory?.entries[0]?.revisionId).toBe(memory.candidate.revisionId);
    const calls = await requirePool().query("SELECT payload->>'name' AS tool_name FROM agent_subtask_events WHERE task_id=$1 AND kind='tool' ORDER BY tool_name", [task.id]);
    expect(calls.rows.map(row => row.tool_name)).toEqual(["skoob_memory_read", "skoob_memory_search"]);
  });

  it("keeps already received memory and completes while new stale reads return unavailable", async () => {
    const f = await fixture(); const memory = await acceptedMemory(f);
    f.run.mockImplementationOnce(async input => {
      const original = await input.invoke("memory-directory", "skoob_memory_search", {}, input.signal);
      await f.service.memory.recordSource(memory.scope, { commandKey: randomUUID(), sourceRef: memory.source.sourceRef,
        contentHash: hash("new canonical source"), contentRef: "objects/new" });
      await expect(input.assertActive()).resolves.toBeUndefined();
      expect(await input.invoke("memory-directory", "skoob_memory_search", {}, input.signal)).toEqual(original);
      expect(await input.invoke("new-memory-directory", "skoob_memory_search", {}, input.signal))
        .toMatchObject({ details: { items: [], retrieval: { unavailable: true } } });
      return complete;
    });
    const result = await createBookDelegationTool(f.options).execute("review-call", { objective: "核对人物" }, new AbortController().signal);
    expect(result.details).toMatchObject({ status: "completed", result: complete.output, finishReason: "toolUse" });
    expect((await f.store.read(f.options.ownerId, result.details.taskId)).deliveryStage).toBe("validated");
  });

  it("acknowledges a completed report without making optional memory freshness a delivery gate", async () => {
    const f = await fixture(); const memory = await acceptedMemory(f);
    const result = await createBookDelegationTool(f.options).execute("review-call", { objective: "核对人物" }, new AbortController().signal);
    await f.service.memory.recordSource(memory.scope, { commandKey: randomUUID(), sourceRef: memory.source.sourceRef,
      contentHash: null, contentRef: null });
    await expect(acknowledgeBookDelegation({ ...f.options, toolCallId: "review-call", toolName: "delegate_task", result: message(result) }))
      .resolves.toBeUndefined();
    expect((await f.store.read(f.options.ownerId, result.details.taskId)).deliveryStage).toBe("consumed");
  });
});
