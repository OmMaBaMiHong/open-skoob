import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { setCostRecorder, withCostContext, type DelegatedTaskSpec } from "@skoob/core";
import { AgentMemorySessionStore, AgentSubtaskStore, costRecorder, createCostRun, queryStrict, requirePool, subtaskDigest } from "@skoob/core/db";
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

it("continues the original author delegation through PG after local files disappear without replaying billed requests", async () => {
  const bodies: Array<{ messages: unknown[]; model: string }> = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); bodies.push(body);
      const answer = bodies.length === 1 ? "已核对：琥珀暗号是 7421。" : "续核完成，保留琥珀暗号 7421。";
      const frame = (delta: unknown, finish: string | null = null, usage?: unknown) => `data: ${JSON.stringify({
        id: `call-${bodies.length}`, object: "chat.completion.chunk", model: "selected-model",
        choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}),
      })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(frame({ role: "assistant", tool_calls: [{ index: 0, id: `yield-${bodies.length}`, type: "function",
        function: { name: "yield", arguments: JSON.stringify({ data: answer }) } }] })
        + frame({}, "tool_calls", { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }) + "data: [DONE]\n\n");
    } catch (error) { errors.push(error); res.writeHead(500); res.end("fixture failed"); }
  });
  servers.push(server);
  await new Promise<void>(accept => server.listen(0, "127.0.0.1", accept));
  const root = await mkdtemp(join(tmpdir(), "skoob-pg-continuation-")); directories.push(root);
  const ownerId = randomUUID(); const sessionId = randomUUID();
  const tasks = new AgentSubtaskStore(requirePool());
  const host: DelegatedTaskHost = { ownerId, service: "selected", apiKey: "fixture-key",
    model: { id: "selected-model", api: "openai-completions", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      contextWindow: 32000, maxTokens: 2048 }, tools: [], context: "作者要求：保留原设定。", outputSchema: { type: "string", minLength: 1 },
    assertActive: async () => {}, invoke: async () => { throw new Error("unexpected tool"); } };
  const makeSpec = (turn: number): DelegatedTaskSpec => ({ taskId: randomUUID(),
    parent: { kind: "book-chat", sessionId, messageId: `message-${turn}`, stepKey: `delegate-${turn}` },
    purpose: "research", instruction: turn === 1 ? "核对暗号并提交报告" : "接着上次的助手资料继续核对", systemPrompt: "你是当前会话的资料助手，交付字符串并调用 yield。保留作者约束。",
    inputDigest: subtaskDigest([sessionId, turn]), modelBindingId: nativeModelBindingId(host.service, host.model), outputContract: "report-v1", budgetRef: `message-${turn}`,
    context: { id: randomUUID(), ownerId, audience: { kind: "author" }, constraints: ["不保存书稿"], evidence: [], allowedToolNames: [] } });
  const costRunId = await createCostRun({ slug: randomUUID(), title: "PG session fixture", ownerUserId: ownerId,
    sourceRevision: "fixed", workflowId: randomUUID(), chapterCount: 1, wordCount: 100 });
  setCostRecorder(costRecorder);
  const first = makeSpec(1);
  const firstService = new DelegationService(tasks, root);
  const receipt = await withCostContext({ runId: costRunId }, () => firstService.bind(host).run(first, new AbortController().signal));
  expect(errors).toEqual([]);
  expect(receipt.status).toBe("completed");
  expect(receipt.nativeSessionRef).toMatch(/^omp-pg:/);
  const saved = await new AgentMemorySessionStore(requirePool()).readCheckpoint(ownerId, receipt.nativeSessionRef!);
  expect(saved.content).toContain("7421");
  expect((await readdir(root, { recursive: true })).filter(file => file.endsWith(".jsonl"))).toEqual([]);
  await tasks.consumed(ownerId, first.taskId, first.inputDigest, `book-chat:${sessionId}:message-1:delegate-1`);
  await rm(join(root, "agent-subtasks"), { recursive: true, force: true });

  const restarted = new DelegationService(new AgentSubtaskStore(requirePool()), root);
  expect((await restarted.result(ownerId, first.taskId)).result?.nativeSessionRef).toBe(receipt.nativeSessionRef);
  expect(bodies).toHaveLength(1);
  const second = makeSpec(2);
  const next = await withCostContext({ runId: costRunId }, () => restarted.bind({ ...host, context: "作者本轮要求：继续核对，不改写暗号。" })
    .run(second, new AbortController().signal));
  expect(next.status).toBe("completed");
  expect(bodies).toHaveLength(2);
  expect(JSON.stringify(bodies[1]!.messages)).toContain("7421");
  expect(JSON.stringify(bodies[1]!.messages)).toContain("作者本轮要求：继续核对，不改写暗号。");
  expect(bodies.every(body => body.model === host.model.id)).toBe(true);
  const rows = await queryStrict<{ status: string; total_tokens: string }>("SELECT status,total_tokens FROM deconstruction_cost_call WHERE run_id=$1", [costRunId]);
  expect(rows).toHaveLength(2);
  expect(rows.every(row => row.status === "succeeded" && Number(row.total_tokens) === 16)).toBe(true);
  expect(errors).toEqual([]);
}, 30000);
