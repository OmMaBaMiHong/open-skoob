import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setCostRecorder, withCostContext, type DelegatedTaskSpec } from "@skoob/core";
import { AgentBudgetStore, AgentMemorySessionStore, AgentSubtaskStore, costRecorder, createCostRun, queryStrict, requirePool, subtaskDigest } from "@skoob/core/db";
import { nativeModelBindingId } from "./context.js";
import { DelegationService, type DelegatedTaskHost } from "./service.js";

const servers: Server[] = [];
const directories: string[] = [];
afterEach(async () => {
  setCostRecorder(undefined);
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(accept => server.close(() => accept()));
  }
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

it("resumes a sealed incomplete PG session with a new epoch, preserving tools and history while using the newly selected model and physical billing", async () => {
  const bodies: Array<{ messages: unknown[]; model: string }> = [];
  let resuming = false; let resumedCalls = 0;
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw));
    if (resuming) resumedCalls++;
    const tool = !resuming && bodies.length === 1 || resuming && resumedCalls === 1 ? "skoob_read_evidence" : resuming ? "yield" : undefined;
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: tool === "yield" ? "final-yield" : "stable-read-call", type: "function",
      function: { name: tool, arguments: JSON.stringify(tool === "yield" ? { data: "续核完成，原文暗号仍是 7421。" } : {}) } }] }
      : { role: "assistant", content: "已读到原文暗号 7421，分析尚未完成。" };
    const frame = (data: unknown, finish: string | null = null, usage?: unknown) => `data: ${JSON.stringify({
      id: `physical-${bodies.length}`, object: "chat.completion.chunk", model: "selected-model",
      choices: [{ index: 0, delta: data, finish_reason: finish }], ...(usage ? { usage } : {}),
    })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(frame(delta) + frame({}, tool ? "tool_calls" : "length", { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }) + "data: [DONE]\n\n");
  });
  servers.push(server);
  await new Promise<void>(accept => server.listen(0, "127.0.0.1", accept));
  const root = await mkdtemp(join(tmpdir(), "skoob-pg-resume-")); directories.push(root);
  const ownerId = randomUUID(); const tasks = new AgentSubtaskStore(requirePool());
  const invoke = vi.fn(async () => ({ text: "原文暗号 7421，禁止改稿。" }));
  const host: DelegatedTaskHost = { ownerId, service: "selected", apiKey: "fixture-key", context: "原作者要求：完整保留暗号，不改写正文。",
    model: { id: "selected-model", api: "openai-completions", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, contextWindow: 32000, maxTokens: 1024 },
    tools: [{ name: "skoob_read_evidence", description: "读取原文", parameters: { type: "object", properties: {}, additionalProperties: false } }],
    outputSchema: { type: "string", minLength: 1 }, assertActive: async () => {}, invoke };
  const spec: DelegatedTaskSpec = { taskId: randomUUID(), parent: { kind: "book-chat", sessionId: randomUUID(), messageId: "original", stepKey: "original-delegate" },
    purpose: "research", instruction: "核对原文暗号，完成分析后交付字符串。", systemPrompt: "保留全部原作者约束，核对资料后使用 yield 交稿。", inputDigest: subtaskDigest("original input"),
    modelBindingId: nativeModelBindingId(host.service, host.model), outputContract: "report-v1", budgetRef: "original",
    context: { id: randomUUID(), ownerId, sourceId: "original-source", sourceRevision: "v1", audience: { kind: "author" }, constraints: ["不改稿"], evidence: [], allowedToolNames: host.tools.map(tool => tool.name) } };
  const costRunId = await createCostRun({ slug: randomUUID(), title: "PG resume fixture", ownerUserId: ownerId,
    sourceRevision: "fixed", workflowId: randomUUID(), chapterCount: 1, wordCount: 100 });
  setCostRecorder(costRecorder);
  const first = await withCostContext({ runId: costRunId }, () => new DelegationService(tasks, root).bind(host).run(spec, new AbortController().signal));
  expect(first.status).toBe("partial");
  expect(first.nativeSessionRef).toMatch(/^omp-pg:/);
  expect(invoke).toHaveBeenCalledTimes(1);
  const old = await tasks.read(ownerId, spec.taskId);
  const firstCalls = bodies.length;
  expect(firstCalls).toBeGreaterThan(1);
  const checkpoint = await new AgentMemorySessionStore(requirePool()).readCheckpoint(ownerId, first.nativeSessionRef!);
  expect(checkpoint.content).toContain("7421");
  expect((await readdir(root, { recursive: true })).filter(path => path.endsWith(".jsonl"))).toEqual([]);
  await rm(join(root, "agent-subtasks"), { recursive: true, force: true });
  const restarted = new DelegationService(new AgentSubtaskStore(requirePool()), root);
  // Ordinary observation and idempotent run remain free of new model execution.
  expect((await restarted.bind(host).observe(spec.taskId))?.status).toBe("partial");
  expect((await restarted.bind(host).run(spec, new AbortController().signal)).status).toBe("partial");
  expect(bodies).toHaveLength(firstCalls);
  // Current authority is checked before any new lease or provider request.
  for (const changed of [
    { ...host, context: "替换原作者约束" },
    { ...host, tools: [] },
    { ...host, outputSchema: { type: "object", properties: { report: { type: "string" } }, required: ["report"] } },
    { ...host, assertActive: async () => { throw new Error("permission revoked"); } },
  ]) await expect(restarted.bind(changed).resume(spec, first.nativeSessionRef!, new AbortController().signal)).rejects.toThrow();
  await expect(restarted.bind(host).resume({ ...spec, context: { ...spec.context, sourceRevision: "v2" } }, first.nativeSessionRef!, new AbortController().signal)).rejects.toThrow();
  expect((await tasks.read(ownerId, spec.taskId)).epoch).toBe(1);
  expect(bodies).toHaveLength(firstCalls);

  resuming = true;
  const continuationParent = { kind: "book-chat" as const, sessionId: (spec.parent as { sessionId: string }).sessionId, messageId: "new-turn", stepKey: "continue-call" };
  const resumedHost = { ...host, service: "current-service", model: { ...host.model, id: "current-model", maxTokens: 2048 }, continuationParent };
  const next = await withCostContext({ runId: costRunId }, () => restarted.bind(resumedHost).resume(spec, first.nativeSessionRef!, new AbortController().signal));
  expect(next.status, JSON.stringify((await tasks.read(ownerId, spec.taskId)).result)).toBe("completed");
  expect(next.executionEpoch).toBe(2);
  expect(next.continuationRef).toMatch(/^continuation-/);
  const replay = await restarted.bind(resumedHost).resume(spec, first.nativeSessionRef!, new AbortController().signal);
  expect(replay).toEqual(next);
  expect(next.nativeSessionRef).not.toBe(first.nativeSessionRef);
  expect(resumedCalls).toBe(2);
  expect(JSON.stringify(bodies[firstCalls]!.messages)).toContain("7421");
  expect(JSON.stringify(bodies[firstCalls]!.messages)).toContain(host.context!);
  expect(bodies.slice(0, firstCalls).every(body => body.model === host.model.id)).toBe(true);
  expect(bodies.slice(firstCalls).every(body => body.model === resumedHost.model.id)).toBe(true);
  expect((await tasks.read(ownerId, spec.taskId)).spec.modelBindingId).toBe(spec.modelBindingId);
  expect(invoke).toHaveBeenCalledTimes(1);
  const current = await tasks.read(ownerId, spec.taskId);
  expect(current).toMatchObject({ attempt: 1, epoch: 2, rootBudgetId: old.rootBudgetId, deliveryStage: "validated" });
  expect(current.spec.parent).toEqual(spec.parent);
  const selections = await queryStrict<{ payload: { service: string; modelId: string } }>(
    "SELECT payload FROM agent_subtask_events WHERE task_id=$1 AND kind='execution_model' ORDER BY created_at", [spec.taskId]);
  expect(selections.map(row => row.payload)).toMatchObject([
    { service: host.service, modelId: host.model.id }, { service: resumedHost.service, modelId: resumedHost.model.id },
  ]);
  await expect(tasks.consumed(ownerId, spec.taskId, spec.inputDigest, "old-message")).rejects.toThrow("SUBTASK_CONSUMPTION_CONFLICT");
  await tasks.consumedContinuation(ownerId, spec.taskId, spec.inputDigest, next.continuationRef!, continuationParent);
  expect(current.result!.usage.reduce((sum, usage) => sum + usage.totalTokens, 0)).toBe(bodies.length * 16);
  expect((await new AgentBudgetStore(requirePool()).read(ownerId, old.rootBudgetId!)).requestsUsed).toBe(bodies.length);
  expect(await tasks.modelRequestCount(ownerId, spec.taskId, 1)).toBe(bodies.length);
  const costs = await queryStrict<{ logical_call_id: string; total_tokens: string }>("SELECT logical_call_id,total_tokens FROM deconstruction_cost_call WHERE run_id=$1", [costRunId]);
  expect(costs).toHaveLength(bodies.length);
  expect(new Set(costs.map(row => row.logical_call_id)).size).toBe(bodies.length);
  expect(costs.every(row => Number(row.total_tokens) === 16)).toBe(true);
  await expect(restarted.bind(host).resume(spec, next.nativeSessionRef!, new AbortController().signal)).rejects.toThrow("SUBTASK_RESUME_CONFLICT");
  // Losing the cumulative host file must not add this epoch's usage to itself during native-file recovery.
  await requirePool().query("UPDATE agent_subtasks SET status='uncertain' WHERE slug=$1", [spec.taskId]);
  await rm(join(root, "agent-subtasks", subtaskDigest([ownerId, spec.taskId]), "1", "epoch-2", "host-receipt.json"));
  const recovered = await restarted.result(ownerId, spec.taskId);
  expect(recovered.result!.usage.reduce((sum, usage) => sum + usage.totalTokens, 0)).toBe(bodies.length * 16);
  expect(recovered.result!.finishReason).toBe("recovered_requires_validation");
  expect(bodies).toHaveLength(firstCalls + 2);
}, 60000);
