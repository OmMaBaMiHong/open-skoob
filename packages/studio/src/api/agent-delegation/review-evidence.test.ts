import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createReviewEvidenceSnapshot, ReviewEvidencePayloadJsonSchema, withLlmCallScope, currentLlmCallScope,
  setCostRecorder, setLlmCallSink, withCostContext, setThinkingNodeOverrides,
  type ReviewEvidenceSnapshot, type SkoobNativeTaskReceipt,
} from "@skoob/core";
import { AgentSubtaskStore, requirePool, saveBook } from "@skoob/core/db";
import { DelegationService } from "./service.js";
import { createNativeModelHost } from "./model-host.js";
import { createReviewEvidencePort } from "./review-evidence.js";
import { runNativeTask, type NativeTaskInvocation } from "./task-executor.js";

const roots: string[] = [], services: DelegationService[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.stop()));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  setCostRecorder(undefined); setLlmCallSink(undefined); setThinkingNodeOverrides({});
});
const usage = { input: 15, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 20 };
const done = (result: unknown): SkoobNativeTaskReceipt => ({ status: "completed", result, output: JSON.stringify(result), usage, finishReason: "toolUse" });
const emptyReport = { observations: [], missing: [], disagreements: [] };
type Fragment = { sourceId: string; sha256: string; start: number; end: number; quote: string; nextOffset: number | null; totalLength: number };

async function fixture(execute: (input: NativeTaskInvocation) => Promise<SkoobNativeTaskReceipt> = async () => done(emptyReport), baseUrl = "https://model.invalid/v1") {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  const root = await mkdtemp(join(tmpdir(), "skoob-review-evidence-")); roots.push(root);
  const ownerId = randomUUID(), bookId = randomUUID();
  await saveBook({ id: bookId, title: "审稿测试书" }, ownerId);
  const snapshot = createReviewEvidenceSnapshot({ bookId, chapterNumber: 3,
    sources: { draft: "😀李明从不饮酒，却举杯喝下烈酒。", currentState: "李明从不饮酒。", hooks: "线索 H1 依赖 H0。",
      systemPrompt: "保护既定人设，不改用户意图。", userPrompt: "正文：😀李明从不饮酒，却举杯喝下烈酒。已确认章纲：只查看酒杯，不饮酒。" } });
  const parentExecution = { workflowId: randomUUID(), stepId: "chapter-3-write", attempt: 2 };
  const selected = { service: "selected-service", apiKey: "private-fixture-key", model: { id: "selected-model", api: "openai-completions" as const,
    baseUrl, contextWindow: 32000, maxTokens: 4096 } };
  const store = new AgentSubtaskStore(requirePool());
  const service = new DelegationService(store, root, execute); services.push(service);
  const assertActive = vi.fn(async () => {});
  const port = createReviewEvidencePort({ ownerId, bookId, selected, service, assertActive });
  const request = { snapshot, parentExecution, signal: new AbortController().signal };
  return { root, ownerId, bookId, snapshot, parentExecution, selected, service, store, assertActive, port, request };
}

it("runs two scoped specialists sequentially with the Core contract, exact model, frozen evidence and no canonical write tools", async () => {
  let active = 0, peak = 0;
  const execute = vi.fn(async (input: NativeTaskInvocation) => {
    peak = Math.max(peak, ++active);
    const quote = await input.invoke("short-quote", "skoob_read_evidence", { sourceId: "draft", query: "李明从不饮酒" }, input.signal) as Fragment;
    expect(quote).toMatchObject({ start: 2, end: 8, quote: "李明从不饮酒" });
    await expect(input.invoke("other-source", "skoob_read_evidence", { sourceId: "../../other-book" }, input.signal)).rejects.toThrow("SOURCE_FORBIDDEN");
    await expect(input.invoke("write", "write_book", {}, input.signal)).rejects.toThrow("SUBTASK_TOOL_FORBIDDEN");
    active--;
    return done({ observations: [{ description: "已确认人物约束与草稿行动存在冲突候选。", repairScope: "local", quotes: [
      { sourceId: quote.sourceId, sha256: quote.sha256, start: quote.start, end: quote.end, quote: quote.quote },
    ] }], missing: [], disagreements: [] });
  });
  const f = await fixture(execute); const reports = await f.port.collect(f.request);
  expect(peak).toBe(1); expect(execute).toHaveBeenCalledTimes(2);
  expect(reports.reviews.map(review => review.specialist)).toEqual(["character-timeline", "hooks-outline"]);
  for (const [index, review] of reports.reviews.entries()) {
    expect(review.status).toBe("completed");
    const input = execute.mock.calls[index]![0];
    const context = JSON.parse(input.request.context!);
    expect(context.providedSources.map((source: { sourceId: string }) => source.sourceId)).toEqual(["systemPrompt", "userPrompt"]);
    for (const source of context.providedSources) {
      const original = f.snapshot.sources.find(item => item.id === source.sourceId)!;
      expect(source).toMatchObject({ sha256: original.sha256, content: original.content });
    }
    expect(input.request.model).toEqual({ ...f.selected.model, requestOptions: { thinkingLevel: "off" } });
    expect(input.apiKey).toBe(f.selected.apiKey);
    expect(input.request.outputSchema).toEqual(ReviewEvidencePayloadJsonSchema);
    expect(input.request.tools.map(tool => tool.name)).toEqual(["skoob_read_evidence"]);
    const task = await f.store.read(f.ownerId, review.receipt!.taskId);
    expect(task.spec).toMatchObject({ purpose: "review-evidence", parent: { kind: "creation", ...f.parentExecution },
      context: { ownerId: f.ownerId, bookId: f.bookId, evidence: expect.arrayContaining([
        { ref: "review-snapshot", revision: f.snapshot.id, digest: f.snapshot.id, required: true },
      ]) } });
    expect(task.spec.instruction).toContain(index === 0 ? "只核对人物" : "只核对伏笔");
    expect(input.request.systemPrompt).toContain("不能从意图扩写隐含硬动作");
    expect(input.request.systemPrompt).toContain("解释歧义放入 disagreements");
    expect(input.request.systemPrompt).toContain("允许 observations 为空数组");
    expect(task.deliveryStage).toBe("validated");
    expect(JSON.stringify(task.spec)).not.toContain(f.selected.apiKey);
  }
});

it("reuses completed receipts for the same frozen input and reruns only a changed snapshot", async () => {
  const execute = vi.fn(async (_input: NativeTaskInvocation) => done(emptyReport));
  const f = await fixture(execute); const first = await f.port.collect(f.request);
  expect(await f.port.collect(f.request)).toEqual(first); expect(execute).toHaveBeenCalledTimes(2);
  const changed = createReviewEvidenceSnapshot({ bookId: f.bookId, chapterNumber: 3,
    sources: { ...Object.fromEntries(f.snapshot.sources.map(source => [source.id, source.content])), draft: "正文已修改" } });
  const next = await f.port.collect({ ...f.request, snapshot: changed });
  expect(execute).toHaveBeenCalledTimes(4);
  expect(next.reviews[0]!.receipt!.inputDigest).not.toBe(first.reviews[0]!.receipt!.inputDigest);
});

it("resolves parent settings inside the actual audit scope and cannot reuse a receipt across policy changes", async () => {
  const execute = vi.fn(async (_input: NativeTaskInvocation) => done(emptyReport));
  const f = await fixture(execute);
  const port = createReviewEvidencePort({ ownerId: f.ownerId, bookId: f.bookId, service: f.service, assertActive: f.assertActive,
    selected: { ...f.selected, model: { ...f.selected.model, id: "deepseek-flash" } },
    parentDefaults: { temperature: 0.7, maxTokens: 24576, thinkingBudget: 2048, extra: {} } });
  setThinkingNodeOverrides({ "audit.fixture": true });
  const first = await withLlmCallScope({ node: "audit.fixture" }, () => port.collect({ ...f.request, requestOptions: { temperature: 0.4 } }));
  expect(execute.mock.calls[0]![0].request.model.requestOptions).toEqual({ temperature: 0.4, thinkingLevel: "inherit", payloadPatch: { thinking: { type: "enabled" } } });
  const second = await withLlmCallScope({ node: "audit.other" }, () => port.collect({ ...f.request, requestOptions: { temperature: 0.4 } }));
  expect(execute.mock.calls[2]![0].request.model.requestOptions).toEqual({ temperature: 0.4, thinkingLevel: "off", payloadPatch: { thinking: { type: "disabled" } } });
  expect(execute).toHaveBeenCalledTimes(4);
  expect(first.reviews[0]!.receipt!.inputDigest).not.toBe(second.reviews[0]!.receipt!.inputDigest);
});

it.each(["source", "digest", "utf16", "quote", "verdict"])("removes invalid %s evidence and returns partial instead of a passing verdict", async invalid => {
  const f = await fixture(async input => {
    const page = await input.invoke("quote", "skoob_read_evidence", { sourceId: "draft", query: "李明" }, input.signal) as Fragment;
    const quote = { sourceId: page.sourceId, sha256: page.sha256, start: page.start, end: page.end, quote: page.quote };
    if (invalid === "source") quote.sourceId = "foreign-source";
    if (invalid === "digest") quote.sha256 = "0".repeat(64);
    if (invalid === "utf16") { quote.start--; quote.end--; }
    if (invalid === "quote") quote.quote = "不存在的原文";
    return done({ observations: [{ description: "待核对", repairScope: "unknown", quotes: [quote] }], missing: [], disagreements: [],
      ...(invalid === "verdict" ? { passed: true, score: 100 } : {}) });
  });
  const result = await f.port.collect(f.request);
  for (const review of result.reviews) {
    expect(review.status).toBe("partial"); expect(review.value).toMatchObject({ observations: [] });
    expect(review.missing?.length).toBeGreaterThan(0);
    expect((await f.store.read(f.ownerId, review.receipt!.taskId)).status).toBe("partial");
  }
});

it("delivers complete original prompts in context and accepts zero observations without rereading them", async () => {
  const execute = vi.fn(async (_input: NativeTaskInvocation) => done(emptyReport));
  const f = await fixture(execute);
  const original = { systemPrompt: " \n原标准。".repeat(7000) + '规则尾部😀\n"原样" ',
    userPrompt: " \n原正文。".repeat(7000) + '正文尾部😀\n"原样" ' };
  const snapshot = createReviewEvidenceSnapshot({ bookId: f.bookId, chapterNumber: 3,
    sources: { ...Object.fromEntries(f.snapshot.sources.map(source => [source.id, source.content])), ...original } });
  const result = await f.port.collect({ ...f.request, snapshot });
  expect(result.reviews.every(review => review.status === "completed")).toBe(true);
  for (const [input] of execute.mock.calls) {
    const context = JSON.parse(input.request.context!);
    expect(context.providedSources.map((source: { sourceId: string; content: string }) => [source.sourceId, source.content])).toEqual(Object.entries(original));
    expect(context.providedSources[0].purpose).toContain("审查标准");
    expect(context.providedSources[1].purpose).toContain("待审素材");
    const task = await f.store.read(f.ownerId, input.request.taskId);
    expect((await f.store.events(f.ownerId, task.id)).some(event => event.kind === "tool")).toBe(false);
  }
});

it("preserves missing evidence and provider failure while allowing the second specialist to finish", async () => {
  let calls = 0;
  const f = await fixture(async input => {
    if (++calls === 1) throw new Error("provider failed");
    return done({ ...emptyReport, missing: ["未提供该伏笔的前置事件"], disagreements: ["章纲意图存在两种解释"] });
  });
  const result = await f.port.collect(f.request);
  expect(result.reviews[0]).toMatchObject({ status: "failed", missing: expect.any(Array) });
  expect(result.reviews[1]).toMatchObject({ status: "completed", value: { missing: ["未提供该伏笔的前置事件"], disagreements: ["章纲意图存在两种解释"] } });
});

it("rejects missing parent, foreign book and changed source digests without model calls", async () => {
  const execute = vi.fn(async () => done(emptyReport)); const f = await fixture(execute);
  for (const request of [{ ...f.request, parentExecution: undefined },
    { ...f.request, snapshot: { ...f.snapshot, bookId: "other" } },
    { ...f.request, snapshot: createReviewEvidenceSnapshot({ bookId: f.bookId, chapterNumber: 3, sources: { draft: "缺少原审稿输入" } }) },
    { ...f.request, snapshot: { ...f.snapshot, sources: f.snapshot.sources.map(source => ({ ...source, sha256: "0".repeat(64) })) } as ReviewEvidenceSnapshot }]) {
    expect((await f.port.collect(request)).reviews.every(review => review.status === "failed")).toBe(true);
  }
  expect(execute).not.toHaveBeenCalled();
});

it("propagates parent cancellation, stops the native child and never starts the next specialist", async () => {
  const controller = new AbortController();
  const execute = vi.fn(async (input: NativeTaskInvocation) => {
    await new Promise<void>(resolve => { input.signal.addEventListener("abort", () => resolve(), { once: true }); controller.abort(new DOMException("Stopped", "AbortError")); });
    return done(emptyReport);
  });
  const f = await fixture(execute);
  await expect(f.port.collect({ ...f.request, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(execute).toHaveBeenCalledTimes(1);
  const task = await f.store.read(f.ownerId, execute.mock.calls[0]![0].request.taskId);
  expect(task).toMatchObject({ status: "cancelled", result: { usage: [usage] } });
});

it("inherits the original workflow and financial scopes for both physical native model requests", async () => {
  const start = vi.fn(async () => {}), finish = vi.fn(async () => {});
  setCostRecorder({ start, finish, gateway: async () => {} });
  const records: unknown[] = []; setLlmCallSink(record => { records.push(record); });
  const f = await fixture(async input => {
    expect(currentLlmCallScope()).toMatchObject({ workflowId: f.parentExecution.workflowId, stepId: f.parentExecution.stepId, bookId: f.bookId });
    const accounting = createNativeModelHost({ taskId: input.request.taskId, attempt: input.request.attempt,
      service: input.service, model: input.request.model.id, baseUrl: input.request.model.baseUrl });
    await accounting.beforeCall("request", input.request.model.id);
    await accounting.finishCall("request", { usage, stopReason: "toolUse" }); await accounting.close();
    return done(emptyReport);
  });
  await withLlmCallScope({ ...f.parentExecution, bookId: f.bookId }, () => withCostContext({ runId: f.parentExecution.workflowId, stage: "auditor" }, () => f.port.collect(f.request)));
  expect(start).toHaveBeenCalledTimes(2); expect(finish).toHaveBeenCalledTimes(2);
  for (const call of start.mock.calls as unknown[][]) expect(call[0]).toMatchObject({ runId: f.parentExecution.workflowId, stage: "auditor", service: f.selected.service, model: f.selected.model.id });
  expect(records).toEqual([expect.objectContaining({ workflowId: f.parentExecution.workflowId, bookId: f.bookId }), expect.objectContaining({ workflowId: f.parentExecution.workflowId, bookId: f.bookId })]);
});

it.each(["quoted", "empty"] as const)("transports full original prompts through the native module and supports %s reports without mandatory rereading", async mode => {
  let f!: Awaited<ReturnType<typeof fixture>>; let physicalRequests = 0;
  const contexts: string[] = [];
  const transportErrors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")); physicalRequests++;
    expect(body.model).toBe("selected-model");
    expect(req.headers.authorization).toBe("Bearer private-fixture-key");
    expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name).sort()).toEqual(["skoob_read_evidence", "task", "wait", "yield"]);
    const transmitted = body.messages.map((message: { content: unknown }) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
    expect(transmitted).toContain(contexts.at(-1)!);
    const context = JSON.parse(contexts.at(-1)!);
    for (const source of context.providedSources) expect(source.content).toBe(f.request.snapshot.sources.find(item => item.id === source.sourceId)!.content);
    const results = body.messages.filter((message: { role: string }) => message.role === "tool");
    const source = f.request.snapshot.sources.find(item => item.id === "userPrompt")!;
    const quote = "只查看酒杯，不饮酒。", start = source.content.indexOf(quote);
    const data = mode === "empty" ? emptyReport : { observations: [{ description: "原稿饮酒行为与明示章纲可能冲突，交由原审稿判断。", repairScope: "local",
      quotes: [{ sourceId: source.id, sha256: source.sha256, start, end: start + quote.length, quote }] }], missing: [], disagreements: [] };
    const tool = mode === "quoted" && results.length === 0
      ? { name: "skoob_read_evidence", arguments: { sourceId: "userPrompt", query: quote } }
      : { name: "yield", arguments: { data } };
    const frame = (delta: unknown, reason: string | null = null, used?: unknown) => `data: ${JSON.stringify({ id: `fixture-${physicalRequests}`, object: "chat.completion.chunk", model: body.model,
      choices: [{ index: 0, delta, finish_reason: reason }], ...(used ? { usage: used } : {}) })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream", "x-client-request-id": `evidence-${physicalRequests}` });
    res.end(frame({ role: "assistant", tool_calls: [{ index: 0, id: `call-${physicalRequests}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] })
      + frame({}, "tool_calls", { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 }) + "data: [DONE]\n\n");
    } catch (error) { transportErrors.push(error); res.writeHead(500); res.end("fixture failed"); }
  });
  servers.push(server); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  f = await fixture(input => { contexts.push(input.request.context!); return runNativeTask({ ...input, request: { ...input.request, maxRuntimeMs: 5000 } }); }, baseUrl);
  f.request.snapshot = createReviewEvidenceSnapshot({ bookId: f.bookId, chapterNumber: 3,
    sources: { ...Object.fromEntries(f.snapshot.sources.map(source => [source.id, source.content])),
      systemPrompt: '  原标准😀\n"保持原样"。'.repeat(300) + "标准最后一字\n ",
      userPrompt: '  原稿😀\n"保持原样"。'.repeat(600) + "已确认章纲：只查看酒杯，不饮酒。正文最后一字\n " } });
  const result = await f.port.collect(f.request);
  expect(transportErrors).toEqual([]);
  expect(result.reviews.map(review => review.status)).toEqual(["completed", "completed"]);
  const requestsPerSpecialist = mode === "quoted" ? 2 : 1;
  expect(physicalRequests).toBe(2 * requestsPerSpecialist);
  for (const review of result.reviews) {
    expect(review.value).toMatchObject({ observations: mode === "quoted" ? [expect.objectContaining({ repairScope: "local" })] : [], missing: [] });
    const task = await f.store.read(f.ownerId, review.receipt!.taskId);
    expect(task.result?.usage[0]?.totalTokens).toBe(20 * requestsPerSpecialist);
    const events = await f.store.events(f.ownerId, task.id);
    expect(events.filter(event => event.kind === "model_result")).toHaveLength(requestsPerSpecialist);
    expect(events.filter(event => event.kind === "tool")).toHaveLength(mode === "quoted" ? 1 : 0);
  }
});
