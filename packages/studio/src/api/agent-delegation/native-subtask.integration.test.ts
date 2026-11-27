import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { setCostRecorder, withCostContext, type SkoobNativeModel } from "@skoob/core";
import { AgentSubtaskStore, requirePool, saveBook, costRecorder, createCostRun, queryStrict, type MemoryScope } from "@skoob/core/db";
import { createBookDelegationTool } from "./book.js";
import { DelegationService } from "./service.js";
import * as nativeSessionHost from "./session-host.js";
import type { BookEvidencePort } from "../general-agent/book-evidence-reader.js";

it("runs native TaskTool parent-child-grandchild through Skoob PG memory, sessions, receipts and physical billing", async () => {
  const ownerId = randomUUID(); const bookId = randomUUID();
  const root = await mkdtemp(join(tmpdir(), "skoob-native-tree-"));
  const service = new DelegationService(new AgentSubtaskStore(requirePool()), root);
  const scope: MemoryScope = { ownerId, domain: "book", domainId: bookId, branchKey: "main" };
  const chapter = "作者确认：林舟的暗号是晨星七三。";
  const hash = createHash("sha256").update(chapter).digest("hex");
  const steps = [0, 0, 0]; const bodies: Array<{ level: number; body: any }> = []; const errors: unknown[] = [];
  const sessionErrors: Array<{ op: string; error: string }> = [];
  const createSessionHost = nativeSessionHost.createNativeSessionHost;
  const sessions = vi.spyOn(nativeSessionHost, "createNativeSessionHost").mockImplementation(async options => {
    const host = await createSessionHost(options);
    return { ...host, invoke: async operation => {
      try { return await host.invoke(operation); }
      catch (error) { sessionErrors.push({ op: operation.op, error: String(error) }); throw error; }
    } };
  });
  const server = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); const user = JSON.stringify(body.messages.filter((m: any) => m.role === "user").at(-1));
      const level = user.includes("TREE_GRAND") ? 2 : user.includes("TREE_CHILD") ? 1 : 0;
      bodies.push({ level, body });
      const step = steps[level]!++;
      if (step > 1) throw new Error(`Unexpected extra model call at level ${level}: ${JSON.stringify(body.messages.at(-1))}`);
      const action = step === 0 ? level === 2
        ? { name: "recall", args: { mode: "search", query: "暗号" } }
        : { name: "task", args: { agent: "skoob-task", task: `${level === 0 ? "TREE_CHILD" : "TREE_GRAND"} 暗号`, name: `review-${level}` } }
        : { name: "yield", args: { data: `层级${level}：已核对暗号与子任务证据。` } };
      const chunk = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({ id: `model-${bodies.length}`,
        object: "chat.completion.chunk", model: "native-tree-fixture", choices: [{ index: 0, delta, finish_reason: finish }],
        ...(finish ? { usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } } : {}) })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call-${level}-${step}`, type: "function",
        function: { name: action.name, arguments: JSON.stringify(action.args) } }] }) + chunk({}, "tool_calls") + "data: [DONE]\n\n");
    } catch (error) { errors.push(error); res.writeHead(500); res.end("fixture failed"); }
  });
  try {
    await saveBook({ id: bookId, title: "原生递归测试" }, ownerId);
    const source = await service.memory.recordSource(scope, { commandKey: randomUUID(), sourceRef: "book-file:chapters/1.md", contentHash: hash, contentRef: `objects/${hash}` });
    const audit = { actorId: "test-host", reason: "fixed author memory", policyVersion: "test-v1" };
    const candidate = await service.memory.propose(scope, { commandKey: randomUUID(), logicalKey: "暗号", kind: "note", content: chapter,
      expectedRevision: null, evidence: [{ type: "source", sourceRef: source.sourceRef, revisionId: source.revisionId, contentHash: hash }], audit });
    await service.memory.accept(scope, { commandKey: randomUUID(), revisionId: candidate.revisionId, audit });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port: BookEvidencePort = { book: async () => ({ id: bookId, title: "原生递归测试", ownerUserId: ownerId, updatedAt: "one" } as never),
      chapters: async () => [{ number: 1, title: "第一章", objectPath: "chapters/1.md", contentSha256: hash } as never],
      files: async () => [], read: async () => chapter, memory: async () => ({ facts: [] }) };
    const model: SkoobNativeModel = { id: "native-tree-fixture", api: "openai-completions", contextWindow: 32000, maxTokens: 2048,
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` };
    const options = { ownerId, bookId, sessionId: randomUUID(), requestId: "one", context: "作者硬约束：保留原人物、大纲和已经确认的正文。",
      selected: { service: "selected", model, apiKey: "fixture-key" }, service, capabilities: [], assertActive: async () => {}, bookPort: port };
    const runId = await createCostRun({ slug: randomUUID(), title: "native tree fixture", ownerUserId: ownerId,
      sourceRevision: "fixed", workflowId: randomUUID(), chapterCount: 1, wordCount: 100 });
    setCostRecorder(costRecorder);
    const result = await withCostContext({ runId }, () => createBookDelegationTool(options)
      .execute("delegate", { objective: "TREE_ROOT 暗号" }, new AbortController().signal));
    expect(errors).toEqual([]);
    expect(sessionErrors).toEqual([]);
    expect(result.details).toMatchObject({ status: "completed" });
    expect(steps, JSON.stringify(bodies.map(({ body }) => body.messages.filter((m: any) => m.role === "tool")))).toEqual([2, 2, 2]);
    const tasks = await queryStrict<any>("SELECT slug,parent_task_slug,root_task_slug,depth,root_budget_id,context_packet,status,delivery_stage,result FROM agent_subtasks WHERE owner_id=$1 ORDER BY depth", [ownerId]);
    expect(tasks).toHaveLength(3);
    expect(tasks.map(task => task.depth)).toEqual([0, 1, 2]);
    expect(tasks.every(task => task.status === "completed")).toBe(true);
    expect(tasks.every(task => task.result.usage.length === 1 && task.result.usage[0].totalTokens === 32)).toBe(true);
    expect(new Set(tasks.map(task => task.root_budget_id)).size).toBe(1);
    expect(new Set(tasks.map(task => task.context_packet.memory.digest)).size).toBe(1);
    expect(tasks.slice(1).every(task => task.delivery_stage === "consumed")).toBe(true);
    expect(tasks[0]!.delivery_stage).toBe("validated");
    const checkpoints = await queryStrict<any>("SELECT task_id,content FROM agent_memory_session_checkpoints WHERE owner_id=$1", [ownerId]);
    expect(checkpoints).toHaveLength(3);
    expect(checkpoints.filter(cp => cp.content.includes('skoob_subtask_result'))).toHaveLength(2);
    expect(bodies.every(({ body }) => body.model === model.id && JSON.stringify(body.messages).includes(options.context))).toBe(true);
    expect(bodies.every(({ body }) => JSON.stringify(body.messages).includes(source.revisionId))).toBe(true);
    // Explicit native recall must reach the grandchild's next model request.
    expect(JSON.stringify(bodies.filter(({ level }) => level === 2).at(-1)!.body.messages.filter((m: any) => m.role === "tool"))).toContain("晨星七三");
    const cost = await queryStrict<{ status: string; total_tokens: string }>("SELECT status,total_tokens FROM deconstruction_cost_call WHERE run_id=$1", [runId]);
    expect(cost).toHaveLength(6); expect(cost.every(row => row.status === "succeeded" && Number(row.total_tokens) === 16)).toBe(true);
    // A restarted host observes the receipt; it does not issue another model call.
    const restarted = new DelegationService(new AgentSubtaskStore(requirePool()), root);
    expect((await restarted.result(ownerId, tasks[0]!.slug)).status).toBe("completed");
    expect(bodies).toHaveLength(6);
  } finally {
    await service.stop(); sessions.mockRestore(); setCostRecorder(undefined); server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
