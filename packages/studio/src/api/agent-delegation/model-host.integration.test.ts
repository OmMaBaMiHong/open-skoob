import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { validate as isUuid } from "uuid";
import { setCostRecorder, setLlmCallSink, withCostContext, withLlmCallScope, type SkoobNativeTaskStart } from "@skoob/core";
import { AgentBudgetStore, requirePool, costRecorder, createCostRun, queryStrict } from "@skoob/core/db";
import { runNativeTask } from "./task-executor.js";

const servers: Server[] = [];
const directories: string[] = [];
afterEach(async () => {
  setCostRecorder(undefined);
  setLlmCallSink(undefined);
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

it.each([3, 2])("enforces a %i-request PG budget at native HTTP retries while preserving the original UUID ledger", async maxRequests => {
  const taskId = `native-cost-${randomUUID()}`;
  const gatewayId = (index: number) => `native-gateway-${taskId}-${index}`;
  const workflowId = `workflow-${randomUUID()}`;
  const budgets = new AgentBudgetStore(requirePool()); const ownerId = randomUUID();
  const budget = await budgets.ensure(ownerId, taskId, { maxRequests, maxTokens: 100000, maxConcurrent: 1, maxRuntimeMs: 30000 });
  const runId = await createCostRun({ slug: taskId, title: "native accounting fixture", ownerUserId: "native-owner",
    sourceRevision: "frozen-review-source", workflowId, chapterCount: 1, wordCount: 100 });
  setCostRecorder(costRecorder);
  const logs: Array<Record<string, unknown>> = [];
  setLlmCallSink(record => { logs.push(record as unknown as Record<string, unknown>); });
  const directory = await mkdtemp(join(tmpdir(), "skoob-native-cost-"));
  directories.push(directory);
  const request: SkoobNativeTaskStart = { type: "start", protocolVersion: 1, taskId, attempt: 2, inputDigest: "e".repeat(64), directory,
    task: "Read the supplied evidence and yield a short report.", systemPrompt: "Only read the supplied source. Yield the final report as a string.",
    tools: [{ name: "skoob_read_evidence", description: "Read frozen evidence", parameters: { type: "object", properties: {} } }],
    model: { id: "native-selected", api: "openai-completions", baseUrl: "", contextWindow: 32000, maxTokens: 2048 },
    outputSchema: { type: "string", minLength: 1 }, maxRuntimeMs: 5000 };
  let physicalCalls = 0;
  const ledgerAtTransport: Array<{ count: number; running: number }> = [];
  const transportErrors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const piece of req) raw += piece;
      const body = JSON.parse(raw); physicalCalls++;
      expect(body.model).toBe(request.model.id);
      expect(req.headers.authorization).toBe("Bearer native-fixture-key");
      const rows = await queryStrict<{ status: string }>("SELECT status FROM deconstruction_cost_call WHERE run_id=$1", [runId]);
      ledgerAtTransport.push({ count: rows.length, running: rows.filter(row => row.status === "running").length });
      const allocation = await budgets.read(ownerId, budget.id);
      expect(allocation.requestsUsed).toBe(physicalCalls);
      expect(allocation.activeRequests).toBe(1);
      if (physicalCalls === 1) {
        res.writeHead(429, { "retry-after": "0", "x-client-request-id": gatewayId(1) });
        res.end('{"error":{"message":"retry fixture"}}');
        return;
      }
      const hasTool = body.messages.some((message: { role: string }) => message.role === "tool");
      const tool = hasTool ? { name: "yield", arguments: { data: "Evidence checked." } }
        : { name: "skoob_read_evidence", arguments: {} };
      const frame = (delta: unknown, finishReason: string | null = null, usage?: unknown) => `data: ${JSON.stringify({
        id: `native-${physicalCalls}`, object: "chat.completion.chunk", model: request.model.id,
        choices: [{ index: 0, delta, finish_reason: finishReason }], ...(usage ? { usage } : {}),
      })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream", "x-client-request-id": gatewayId(physicalCalls) });
      res.end(frame({ role: "assistant", tool_calls: [{ index: 0, id: `tool-${physicalCalls}`, type: "function",
        function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] })
        + frame({}, "tool_calls", { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }) + "data: [DONE]\n\n");
    } catch (error) { transportErrors.push(error); res.writeHead(500); res.end("fixture failed"); }
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  request.model.baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const requestIds: string[] = [];
  const result = await withLlmCallScope({ workflowId, stepId: "chapter_write-1", bookId: taskId }, () =>
    withCostContext({ runId, stage: "auditor", substep: "independent-evidence" }, () => runNativeTask({
      request, apiKey: "native-fixture-key", service: "native-fixture", signal: new AbortController().signal,
      assertActive: async () => {}, invoke: async () => ({ text: "Frozen source evidence" }),
      budget: {
        reserve: async id => { await budgets.reserve(ownerId, budget.id, id, 10000); },
        settle: async (id, outcome) => { await budgets.finish(ownerId, budget.id, id, outcome); },
        assertActive: () => budgets.assertActive(ownerId, budget.id),
      },
      onEvent: async event => { if (event.type === "model_request") requestIds.push(event.requestId); },
    })));
  expect(transportErrors).toEqual([]);
  if (maxRequests === 3) { expect(result.status).toBe("completed"); expect(result.result).toBe("Evidence checked."); }
  else expect(result.status).not.toBe("completed");
  expect(physicalCalls).toBe(maxRequests);
  expect(requestIds).toHaveLength(3);
  expect(ledgerAtTransport).toEqual(Array.from({ length: maxRequests }, (_, index) => ({ count: index + 1, running: 1 })));
  const rows = await queryStrict<{ logical_call_id: string; status: string; stage: string; substep: string; service: string; model: string;
    gateway_request_id: string; total_tokens: string; finished_at: Date | null }>(
    "SELECT * FROM deconstruction_cost_call WHERE run_id=$1 ORDER BY started_at,id", [runId]);
  expect(rows).toHaveLength(maxRequests);
  expect(rows.every(row => isUuid(row.logical_call_id))).toBe(true);
  expect(new Set(rows.map(row => row.logical_call_id)).size).toBe(maxRequests);
  expect(rows.map(row => row.status)).toEqual(["failed", "succeeded", "succeeded"].slice(0, maxRequests));
  expect(rows.map(row => Number(row.total_tokens))).toEqual([0, 16, 16].slice(0, maxRequests));
  expect(rows.map(row => row.gateway_request_id)).toEqual([1, 2, 3].slice(0, maxRequests).map(index => `client:${gatewayId(index)}`));
  expect(rows.every(row => row.finished_at && row.stage === "auditor" && row.substep === "independent-evidence"
    && row.service === "native-fixture" && row.model === request.model.id)).toBe(true);
  expect(logs.map(log => log.site)).toEqual(requestIds.slice(0, maxRequests).map(id => `omp/${taskId}/2/${id}`));
  expect(logs.every(log => log.workflowId === workflowId && log.bookId === taskId && log.stepId === "chapter_write-1")).toBe(true);
  expect(result.usage.totalTokens).toBe((maxRequests - 1) * 16);
  expect(await budgets.read(ownerId, budget.id)).toMatchObject({ requestsUsed: maxRequests,
    tokensSpent: String((maxRequests - 1) * 16), tokensReserved: "10000", activeRequests: 0, pricingStatus: "unpriced" });
});
