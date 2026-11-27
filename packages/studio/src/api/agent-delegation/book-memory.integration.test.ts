import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { setCostRecorder, withCostContext, type SkoobNativeModel } from "@skoob/core";
import { AgentSubtaskStore, requirePool, saveBook, costRecorder, createCostRun, queryStrict, type MemoryScope } from "@skoob/core/db";
import { createBookDelegationTool, acknowledgeBookDelegation } from "./book.js";
import { DelegationService } from "./service.js";
import { MemoryMaintenanceWorker } from "../memory-maintenance-worker.js";
import { createTianwangRetrieval, type TianwangMemoryRetrieval } from "@skoob/tianwang";
import neo4j from "neo4j-driver";
import { createMemorySearch } from "./memory-search.js";
import type { BookEvidencePort } from "../general-agent/book-evidence-reader.js";

it.each([false, true])("uses frozen recall inside the original native book assistant, indexed=%s, and excludes replaced memory", async indexed => {
  const ownerId = randomUUID(); const bookId = randomUUID();
  const root = await mkdtemp(join(tmpdir(), "skoob-book-memory-"));
  const tasks = new AgentSubtaskStore(requirePool()); const service = new DelegationService(tasks, root);
  const scope: MemoryScope = { ownerId, domain: "book", domainId: bookId, branchKey: "main" };
  const chapter = "林舟遵照作者确认的设定行动。";
  const hash = createHash("sha256").update(chapter).digest("hex");
  const markers = ["旧版已采纳记忆暗号七四二一", "新版已采纳记忆暗号九六八三"];
  const audit = { actorId: "test-host", reason: "fixture acceptance", policyVersion: "test-v1" };
  let revisionId = "";
  const projected = new Map<string, string[]>();
  // Only an explicitly supplied disposable endpoint enables the real Neo4j boundary.
  const neo4jTestUri = process.env.SKOOB_MEMORY_NEO4J_TEST_URI;
  const retrieval = indexed && neo4jTestUri ? createTianwangRetrieval({
    SKOOB_NEO4J_URI: neo4jTestUri, SKOOB_NEO4J_USER: "neo4j", SKOOB_NEO4J_PASSWORD: "fixture-password",
  }, {
    embedder: { dimensions: 4, embed: async texts => texts.map(() => [1, 0, 0, 0]) },
    reranker: { rerank: async (_query, texts) => texts.map((_, i) => texts.length - i) },
  }) : null;
  let collectionKey: string | undefined;
  let indexedSearches = 0;
  const memoryIndex: TianwangMemoryRetrieval = {
    upsert: async projection => {
      collectionKey = projection.collectionKey;
      const chunkIds = projection.chunks.map(chunk => chunk.id);
      projected.set(projection.revisionId, chunkIds);
      return retrieval?.memory ? retrieval.memory.upsert(projection) : { digest: projection.digest, chunkIds };
    },
    invalidate: async (collection, revisions) => {
      await retrieval?.memory?.invalidate(collection, revisions);
      for (const id of revisions) projected.delete(id);
    },
    purge: async collection => { await retrieval?.memory?.purge(collection); projected.clear(); },
    search: async (collection, allowedIds, query, limit) => {
      indexedSearches++;
      expect(allowedIds).toEqual(projected.get(revisionId));
      return retrieval?.memory ? retrieval.memory.search(collection, allowedIds, query, limit) : [...allowedIds];
    },
  };
  // Limit this integration fixture's consumer to its own book; production uses global SKIP LOCKED.
  const workerErrors: unknown[] = [];
  const worker = new MemoryMaintenanceWorker({
    claimNextIndexJob: name => service.memory.claimJob(scope, name),
    renewIndexJob: lease => service.memory.renewIndexJob(lease),
    prepareIndexJob: lease => service.memory.prepareIndexJob(lease),
    finishIndexJob: (lease, work, receipt) => service.memory.finishIndexJob(lease, work, receipt),
    failJob: (lease, error, retry) => service.memory.failJob(lease, error, retry),
  }, memoryIndex, error => workerErrors.push(error));
  const bodies: Array<{ messages: unknown[]; model: string; tools: unknown[] }> = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      bodies.push(JSON.parse(raw));
      const step = (bodies.length - 1) % 3; const turn = Math.floor((bodies.length - 1) / 3);
      const name = step === 0 ? "skoob_memory_search" : step === 1 ? "skoob_memory_read" : "yield";
      const args = step === 0 ? { query: "暗号" } : step === 1 ? { revisionId } : { data: `已核对：${markers[turn]}。来源：第一章。` };
      const frame = (delta: unknown, finish: string | null = null, usage?: unknown) => `data: ${JSON.stringify({
        id: `call-${bodies.length}`, object: "chat.completion.chunk", model: "memory-fixture",
        choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}),
      })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(frame({ role: "assistant", tool_calls: [{ index: 0, id: `tool-${bodies.length}`, type: "function",
        function: { name, arguments: JSON.stringify(args) } }] })
        + frame({}, "tool_calls", { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }) + "data: [DONE]\n\n");
    } catch (error) { errors.push(error); res.writeHead(500); res.end("fixture failed"); }
  });
  try {
    await saveBook({ id: bookId, title: "记忆接线夹具" }, ownerId);
    const source = await service.memory.recordSource(scope, { commandKey: randomUUID(), sourceRef: "book-file:chapters/1.md", contentHash: hash, contentRef: `objects/${hash}` });
    const accept = async (turn: number) => {
      const candidate = await service.memory.propose(scope, { commandKey: randomUUID(), logicalKey: "暗号备忘", kind: "note",
        content: markers[turn]!, expectedRevision: revisionId || null,
        evidence: [{ type: "source", sourceRef: source.sourceRef, revisionId: source.revisionId, contentHash: hash }], audit });
      expect((await service.memory.accept(scope, { commandKey: randomUUID(), revisionId: candidate.revisionId, audit })).status).toBe("accepted");
      revisionId = candidate.revisionId;
      if (indexed) {
        while (await worker.tick()) { /* drain this book's durable source/accept jobs */ }
        expect(workerErrors).toEqual([]);
      }
    };
    await accept(0);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port: BookEvidencePort = {
      book: async () => ({ id: bookId, title: "记忆接线夹具", ownerUserId: ownerId, updatedAt: "one" } as never),
      chapters: async () => [{ number: 1, title: "第一章", objectPath: "chapters/1.md", contentSha256: hash } as never],
      files: async () => [], read: async () => chapter, memory: async () => ({ facts: [] }),
    };
    const model: SkoobNativeModel = { id: "memory-fixture", api: "openai-completions", contextWindow: 32000, maxTokens: 2048,
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` };
    const options = { ownerId, bookId, sessionId: randomUUID(), requestId: "one", context: "作者原始要求：保留人物和既有大纲。",
      selected: { service: "selected", model, apiKey: "fixture-key" }, service, capabilities: [], assertActive: async () => {}, bookPort: port,
      ...(indexed ? { memoryIndex } : {}) };
    const runId = await createCostRun({ slug: randomUUID(), title: "PG memory native fixture", ownerUserId: ownerId,
      sourceRevision: "fixed", workflowId: randomUUID(), chapterCount: 1, wordCount: 100 });
    setCostRecorder(costRecorder);
    const first = await withCostContext({ runId }, () => createBookDelegationTool(options).execute("delegate", { objective: "核对暗号" }, new AbortController().signal));
    expect(first.details).toMatchObject({ status: "completed", result: expect.stringContaining(markers[0]!) });
    expect(bodies).toHaveLength(3);
    expect(JSON.stringify(bodies[1]!.messages)).toContain(markers[0]);
    expect(JSON.stringify(bodies[2]!.messages)).toContain(source.revisionId);
    await acknowledgeBookDelegation({ ...options, toolCallId: "delegate", toolName: "delegate_task",
      result: { ...first, role: "toolResult", toolName: "delegate_task", toolCallId: "delegate", isError: false, timestamp: Date.now() } });
    await accept(1);
    const second = await withCostContext({ runId }, () => createBookDelegationTool({ ...options, requestId: "two" })
      .execute("delegate", { objective: "继续核对暗号" }, new AbortController().signal));
    expect(second.details).toMatchObject({ status: "completed", result: expect.stringContaining(markers[1]!) });
    expect(bodies).toHaveLength(6);
    expect(JSON.stringify(bodies.slice(3))).not.toContain(markers[0]);
    expect(JSON.stringify(bodies[4]!.messages)).toContain(markers[1]);
    expect(bodies.every(body => body.model === model.id && JSON.stringify(body.messages).includes(options.context))).toBe(true);
    if (retrieval?.memory && collectionKey) {
      const snapshot = await service.memory.freezeRead(scope, [
        { type: "source", sourceRef: source.sourceRef, revisionId: source.revisionId, contentHash: hash },
      ]);
      const driver = neo4j.driver(neo4jTestUri!, neo4j.auth.basic("neo4j", "fixture-password"));
      try {
        await driver.executeQuery("MATCH (c:TianwangMemoryChunk {collectionKey:$key}) DETACH DELETE c", { key: collectionKey });
      } finally { await driver.close(); }
      const missing = await createMemorySearch(service.memory, snapshot, retrieval.memory);
      expect(await missing("暗号", 0)).toMatchObject({ retrieval: { mode: "pg", indexState: "unavailable" } });
      while (await worker.tick()) { /* replay the durable rebuild without another model call */ }
      expect(workerErrors).toEqual([]);
      const rebuilt = await createMemorySearch(service.memory, snapshot, retrieval.memory);
      expect(await rebuilt("暗号", 0)).toMatchObject({ retrieval: { mode: "hybrid", indexState: "ready" },
        items: [{ revisionId, brief: markers[1] }] });
    }
    const rows = await queryStrict<{ status: string; total_tokens: string }>("SELECT status,total_tokens FROM deconstruction_cost_call WHERE run_id=$1", [runId]);
    expect(rows).toHaveLength(6);
    expect(rows.every(row => row.status === "succeeded" && Number(row.total_tokens) === 16)).toBe(true);
    expect(errors).toEqual([]);
    // Each turn prepares memory automatically, then executes the explicit search tool.
    expect(indexedSearches).toBe(indexed ? 4 : 0);
    if (indexed) expect(JSON.stringify(bodies[4]!.messages)).toContain("hybrid");
  } finally {
    await worker.stop();
    if (collectionKey) await retrieval?.memory?.purge(collectionKey);
    await retrieval?.close();
    await service.stop(); setCostRecorder(undefined);
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
