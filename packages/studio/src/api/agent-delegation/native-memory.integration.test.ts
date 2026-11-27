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
import type { BookEvidencePort } from "../general-agent/book-evidence-reader.js";

it("uses native memory lifecycle and candidate tools from original book chat with metered reflection", async () => {
  const ownerId = randomUUID(); const bookId = randomUUID();
  const root = await mkdtemp(join(tmpdir(), "skoob-native-memory-"));
  const service = new DelegationService(new AgentSubtaskStore(requirePool()), root);
  const scope: MemoryScope = { ownerId, domain: "book", domainId: bookId, branchKey: "main" };
  const chapter = "作者已确认林舟的暗号是晨星七三。";
  const marker = "林舟的暗号是晨星七三";
  const summary = "待审整理：林舟的暗号为晨星七三，仍需核对原章节。";
  const hash = createHash("sha256").update(chapter).digest("hex");
  let sourceId = ""; let turn = 0; let step = 0;
  const bodies: Array<{ messages: unknown[]; model: string; tools?: unknown[] }> = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); bodies.push(body);
      const reflection = JSON.stringify(body.messages).includes("请整理以下授权记忆短目录");
      let delta: unknown;
      if (reflection) delta = { role: "assistant", content: summary };
      else {
        const action = turn === 0 ? [
          { name: "recall", args: { mode: "sources" } },
          { name: "retain", args: { logicalKey: "identity", kind: "fact", content: marker,
            sourceRevisionIds: [sourceId], memoryRevisionIds: [], reason: "核对原章节后的候选记录" } },
          { name: "yield", args: { data: "已提出带来源候选，尚未采纳。" } },
        ][step++] : [
          { name: "reflect", args: { query: "暗号", logicalKey: "reflection" } },
          { name: "yield", args: { data: "已提出整理候选，原书稿保留。" } },
        ][step++];
        if (!action) throw new Error("Unexpected extra native model call");
        delta = { role: "assistant", tool_calls: [{ index: 0, id: `tool-${turn}-${step}`, type: "function",
          function: { name: action.name, arguments: JSON.stringify(action.args) } }] };
      }
      const frame = (value: unknown, finish: string | null = null, usage?: unknown) => `data: ${JSON.stringify({
        id: `call-${bodies.length}`, object: "chat.completion.chunk", model: "native-memory-fixture",
        choices: [{ index: 0, delta: value, finish_reason: finish }], ...(usage ? { usage } : {}),
      })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(frame(delta) + frame({}, reflection ? "stop" : "tool_calls",
        { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }) + "data: [DONE]\n\n");
    } catch (error) { errors.push(error); res.writeHead(500); res.end("fixture failed"); }
  });
  try {
    await saveBook({ id: bookId, title: "原生记忆候选夹具" }, ownerId);
    const source = await service.memory.recordSource(scope, { commandKey: randomUUID(), sourceRef: "book-file:chapters/1.md", contentHash: hash, contentRef: `objects/${hash}` });
    sourceId = source.revisionId;
    const before = await service.memory.freezeRead(scope, [{ type: "source", sourceRef: source.sourceRef, revisionId: sourceId, contentHash: hash }]);
    expect(before.entries).toEqual([]);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port: BookEvidencePort = {
      book: async () => ({ id: bookId, title: "原生记忆候选夹具", ownerUserId: ownerId, updatedAt: "one" } as never),
      chapters: async () => [{ number: 1, title: "第一章", objectPath: "chapters/1.md", contentSha256: hash } as never],
      files: async () => [], read: async () => chapter, memory: async () => ({ facts: [] }),
    };
    const model: SkoobNativeModel = { id: "native-memory-fixture", api: "openai-completions", contextWindow: 32000, maxTokens: 2048,
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` };
    const options = { ownerId, bookId, sessionId: randomUUID(), requestId: "one", context: "作者原要求：保留既有人物和大纲，不改正文。",
      selected: { service: "selected", model, apiKey: "fixture-key" }, service, capabilities: [], assertActive: async () => {}, bookPort: port };
    const runId = await createCostRun({ slug: randomUUID(), title: "native memory fixture", ownerUserId: ownerId,
      sourceRevision: "fixed", workflowId: randomUUID(), chapterCount: 1, wordCount: 100 });
    setCostRecorder(costRecorder);
    const first = await withCostContext({ runId }, () => createBookDelegationTool(options).execute("delegate", { objective: "核对暗号并提出记忆候选" }, new AbortController().signal));
    expect(first.details).toMatchObject({ status: "completed" });
    expect(bodies).toHaveLength(3);
    expect(JSON.stringify(bodies[0]!.messages)).toContain("Skoob 记忆使用");
    expect(JSON.stringify(bodies[0]!.messages)).toContain(sourceId);
    expect(JSON.stringify(bodies[2]!.messages)).toContain('proposed');
    const candidates = await queryStrict<{ slug: string; accepted_revision: string | null }>(`SELECT r.slug,i.accepted_revision
      FROM agent_memory_revisions r JOIN agent_memory_items i ON i.slug=r.item_id WHERE r.owner_id=$1`, [ownerId]);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.accepted_revision).toBeNull();
    expect((await service.memory.freezeRead(scope, before.sources)).entries).toEqual([]);
    const taskId = (first.details as { taskId: string }).taskId;
    const events = await queryStrict<{ audit: { taskId?: string } }>("SELECT audit FROM agent_memory_events WHERE owner_id=$1 AND action='proposed'", [ownerId]);
    expect(JSON.stringify(events)).toContain(taskId);
    await acknowledgeBookDelegation({ ...options, toolCallId: "delegate", toolName: "delegate_task",
      result: { ...first, role: "toolResult", toolName: "delegate_task", toolCallId: "delegate", isError: false, timestamp: Date.now() } });
    await service.memory.accept(scope, { commandKey: randomUUID(), revisionId: candidates[0]!.slug,
      audit: { actorId: "test-host", reason: "fixture host acceptance", policyVersion: "test-v1" } });
    turn = 1; step = 0;
    const second = await withCostContext({ runId }, () => createBookDelegationTool({ ...options, requestId: "two" })
      // The PG-only fallback is literal keyword retrieval; semantic ranking belongs to the existing indexed path.
      .execute("delegate", { objective: "暗号" }, new AbortController().signal));
    expect(second.details).toMatchObject({ status: "completed" });
    expect(bodies).toHaveLength(6);
    expect(JSON.stringify(bodies[3]!.messages)).toContain(marker);
    expect(bodies.every(body => body.model === model.id && JSON.stringify(body.messages).includes(options.context))).toBe(true);
    const reflected = await queryStrict<{ slug: string; content: string; accepted_revision: string | null }>(`SELECT r.slug,r.content,i.accepted_revision
      FROM agent_memory_revisions r JOIN agent_memory_items i ON i.slug=r.item_id
      WHERE r.owner_id=$1 AND i.logical_key='reflection'`, [ownerId]);
    expect(reflected).toHaveLength(1);
    expect(reflected[0]).toMatchObject({ content: summary, accepted_revision: reflected[0]!.slug });
    const current = await service.memory.freezeRead(scope, before.sources);
    expect(current.entries.map(entry => entry.revisionId)).toEqual([candidates[0]!.slug, reflected[0]!.slug]);
    expect((await service.memory.readSource(scope, source.sourceRef))?.contentHash).toBe(hash);
    const cost = await queryStrict<{ status: string; total_tokens: string }>("SELECT status,total_tokens FROM deconstruction_cost_call WHERE run_id=$1", [runId]);
    expect(cost).toHaveLength(6);
    expect(cost.every(row => row.status === "succeeded" && Number(row.total_tokens) === 16)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await service.stop(); setCostRecorder(undefined);
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 45000);
