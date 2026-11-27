import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { setCostRecorder, withCostContext, type DelegatedTaskSpec } from "@skoob/core";
import { AgentBudgetStore, AgentSubtaskStore, costRecorder, createCostRun, requirePool, subtaskDigest } from "@skoob/core/db";
import { nativeModelBindingId } from "./context.js";
import { DelegationService, type DelegatedTaskHost } from "./service.js";
import * as nativeSessionHost from "./session-host.js";

it.each([false, true])("native child continuation retains PG history, rejects changed output contracts and charges physical calls (changed schema: %s)", async changedSchema => {
  const ownerId = randomUUID(); const pool = requirePool();
  const directory = await mkdtemp(join(tmpdir(), "skoob-native-wake-"));
  const tasks = new AgentSubtaskStore(pool); const service = new DelegationService(tasks, directory);
  const bodies: any[] = []; const errors: unknown[] = [];
  const sessionErrors: string[] = [];
  const createSessionHost = nativeSessionHost.createNativeSessionHost;
  const sessions = vi.spyOn(nativeSessionHost, "createNativeSessionHost").mockImplementation(async options => {
    const host = await createSessionHost(options);
    return { ...host, invoke: async operation => {
      try { return await host.invoke(operation); }
      catch (error) { sessionErrors.push(`${options.lease.id}:${operation.op}:${String(error)}`); throw error; }
    } };
  });
  let parentCalls = 0; let childCalls = 0;
  const server = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); bodies.push(body);
      const user = JSON.stringify(body.messages.filter((m: any) => m.role === "user").at(-1));
      const child = user.includes("CHILD_INITIAL") || user.includes("CHILD_WAKE");
      let name: string; let args: unknown;
      if (child) {
        childCalls++;
        if (childCalls > 2) throw new Error("unexpected child execution");
        if (childCalls === 2) expect(JSON.stringify(body.messages)).toContain("CHILD_SECRET_7421");
        name = "yield"; args = { data: childCalls === 1 ? "CHILD_SECRET_7421 初次核对完成" : "保留 CHILD_SECRET_7421，补充核对完成" };
      } else {
        const step = parentCalls++;
        if (step === 0) { name = "task"; args = { agent: "skoob-task", task: "CHILD_INITIAL 核对资料", name: "reader" }; }
        else if (step === 1) {
          const childTask = await pool.query("SELECT slug,lease_epoch FROM agent_subtasks WHERE owner_id=$1 AND depth=1", [ownerId]);
          expect(childTask.rows).toHaveLength(1);
          expect(childTask.rows[0].lease_epoch).toBe(1);
          expect(JSON.stringify(body.messages.filter((m: any) => m.role === "tool"))).toContain(childTask.rows[0].slug);
          name = "task"; args = { agent: "skoob-task", continueTaskId: childTask.rows[0].slug, task: "CHILD_WAKE 在原结论上补充核对",
            ...(changedSchema ? { outputSchema: { type: "object", properties: { changed: { type: "boolean" } } } } : {}) };
        } else if (step === 2) { name = "yield"; args = { data: "已采纳子助手的两轮核对" }; }
        else throw new Error("unexpected parent execution");
      }
      const frame = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({ id: `physical-${bodies.length}`,
        object: "chat.completion.chunk", model: "wake-model", choices: [{ index: 0, delta, finish_reason: finish }],
        ...(finish ? { usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } } : {}) })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(frame({ role: "assistant", tool_calls: [{ index: 0, id: `call-${child ? "child" : "parent"}-${child ? childCalls : parentCalls}`,
        type: "function", function: { name, arguments: JSON.stringify(args) } }] }) + frame({}, "tool_calls") + "data: [DONE]\n\n");
    } catch (error) { errors.push(error); res.writeHead(500); res.end("fixture failed"); }
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const host: DelegatedTaskHost = { ownerId, service: "selected", apiKey: "fixture", context: "原作者约束：保留确认的正文。",
      model: { id: "wake-model", api: "openai-completions", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, contextWindow: 32000, maxTokens: 1024 },
      tools: [], outputSchema: { type: "string" }, assertActive: async () => {}, invoke: async () => { throw new Error("no tools granted"); } };
    const spec: DelegatedTaskSpec = { taskId: randomUUID(), parent: { kind: "book-chat", sessionId: randomUUID(), messageId: "root", stepKey: "delegate" },
      purpose: "research", instruction: "ROOT 调用助手核对，再请同一助手补充", systemPrompt: "保留约束，使用 task 委派与续话，完成后 yield 字符串。",
      inputDigest: subtaskDigest("wake fixture"), modelBindingId: nativeModelBindingId(host.service, host.model), outputContract: "report", budgetRef: "original",
      context: { id: randomUUID(), ownerId, audience: { kind: "author" }, constraints: [], evidence: [], allowedToolNames: [] } };
    const runId = await createCostRun({ slug: randomUUID(), title: "native wake", ownerUserId: ownerId, sourceRevision: "v1", workflowId: randomUUID(), chapterCount: 1, wordCount: 1 });
    setCostRecorder(costRecorder);
    const receipt = await withCostContext({ runId }, () => service.bind(host).run(spec, new AbortController().signal));
    expect(errors).toEqual([]); expect(sessionErrors).toEqual([]);
    expect(receipt.status, JSON.stringify({ parentCalls, childCalls, task: await tasks.read(ownerId, spec.taskId),
      children: (await pool.query("SELECT slug,status,result FROM agent_subtasks WHERE owner_id=$1 AND depth=1", [ownerId])).rows,
      tools: bodies.flatMap(body => body.messages.filter((m: any) => m.role === "tool")) })).toBe(changedSchema ? "failed" : "completed");
    expect([parentCalls, childCalls]).toEqual([3, changedSchema ? 1 : 2]);
    const rows = await pool.query("SELECT slug,lease_epoch,depth,result,delivery_stage,root_budget_id FROM agent_subtasks WHERE owner_id=$1 ORDER BY depth", [ownerId]);
    expect(rows.rows).toHaveLength(2);
    const child = rows.rows[1];
    expect(child.lease_epoch).toBe(changedSchema ? 1 : 2); expect(child.delivery_stage).toBe(changedSchema ? "validated" : "consumed");
    expect(child.root_budget_id).toBe(rows.rows[0].root_budget_id);
    expect(child.result.usage.reduce((sum: number, usage: any) => sum + usage.totalTokens, 0)).toBe(changedSchema ? 16 : 32);
    const checkpoints = await pool.query("SELECT content FROM agent_memory_session_checkpoints WHERE owner_id=$1 AND task_id=$2", [ownerId, child.slug]);
    expect(checkpoints.rows).toHaveLength(changedSchema ? 1 : 2);
    expect(checkpoints.rows.every(row => row.content.includes("CHILD_SECRET_7421"))).toBe(true);
    const root = await tasks.read(ownerId, spec.taskId);
    expect(await new AgentBudgetStore(pool).read(ownerId, root.rootBudgetId!)).toMatchObject({ requestsUsed: changedSchema ? 4 : 5, tokensSpent: changedSchema ? "64" : "80" });
    const costs = await pool.query("SELECT logical_call_id,total_tokens FROM deconstruction_cost_call WHERE run_id=$1", [runId]);
    expect(costs.rows).toHaveLength(changedSchema ? 4 : 5); expect(new Set(costs.rows.map(row => row.logical_call_id)).size).toBe(changedSchema ? 4 : 5);
    expect(costs.rows.every(row => Number(row.total_tokens) === 16)).toBe(true);
  } finally {
    await service.stop(); sessions.mockRestore(); setCostRecorder(undefined); server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}, 60000);
