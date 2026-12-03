import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type Api } from "@earendil-works/pi-ai";
import { GeneralArtifactService, type AgentMessageInput } from "@skoob/core";
import { GeneralAgentStore, requirePool, saveBook, upsertChapter, listChapters } from "@skoob/core/db";
import { GeneralAgentWorker } from "./worker.js";
import { createChapterReviewTools } from "./review-tools.js";

const fixtures = vi.hoisted(() => ({ files: new Map<string, string>() }));
// Only object storage is a fixture. Book ownership/index, memory, tool ledger and artifact ledger use real PG in skoob_test.
vi.mock("@skoob/core/db", async original => ({ ...await original<typeof import("@skoob/core/db")>(),
  listBookFiles: async () => [...fixtures.files.keys()], readBookFile: async (_book: string, path: string) => fixtures.files.get(path) ?? null,
}));

it("runs the native review from the Skoob durable worker, commits a report and never changes the book", async () => {
  const pool = requirePool(); expect((await pool.query("SELECT current_schema() AS schema")).rows[0].schema).toBe("skoob_test");
  await pool.query("TRUNCATE agent_public_event,agent_tool_call,agent_input,agent_run,agent_artifact,agent_workspace,agent_attachment_segment,agent_attachment");
  const owner = randomUUID(); const bookId = `omp-test-${randomUUID()}`;
  fixtures.files.set("chapters/1.md", "第一章：第三日清晨，林舟在北门登记入城。她的左眼失明，看不见左侧。");
  fixtures.files.set("chapters/2.md", "第二章：第二日傍晚，林舟已在城里住了三天。她闭上右眼，仅凭左眼看清街对面的灯号。她想起第三日才会第一次入城，转身回家。");
  fixtures.files.set("story/characters/林舟.md", "林舟，左眼自幼失明，第三日第一次进入此城。没有治愈或重生设定。");
  fixtures.files.set("story/outline/story_frame.md", "现实悬疑，无时间旅行。第一章第三日入城，第二章第五日离开。父亲留下的铜钥匙用于后续开门，尚未回收。");
  await saveBook({ id: bookId, title: "OMP 联合审校隔离验收", genre: "悬疑", status: "writing" }, owner);
  for (const number of [1, 2]) {
    const text = fixtures.files.get(`chapters/${number}.md`)!;
    await upsertChapter(bookId, { number, title: `第${number}章`, status: "draft", wordCount: text.length, objectPath: `chapters/${number}.md`,
      contentSha256: createHash("sha256").update(text).digest("hex"), meta: {} });
  }
  const before = await listChapters(bookId);
  const root = await mkdtemp(join(tmpdir(), "skoob-omp-worker-"));
  const store = new GeneralAgentStore(pool); const artifacts = new GeneralArtifactService(pool, root);
  const { sessionId } = await store.createSession(owner, randomUUID());
  process.env.SKOOB_CHAPTER_REVIEW_SESSIONS = sessionId;
  let count = 0;
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); count++;
    const users = body.messages.filter((message: any) => message.role === "user").map((message: any) => JSON.stringify(message.content)).join("\n");
    const child = /WORKER_CHILD_(\w+)/.exec(users)?.[1];
    const results = body.messages.filter((message: any) => message.role === "tool");
    let tool: { name: string; arguments: unknown } | undefined; let text = "";
    if (child) tool = results.length ? { name: "yield", arguments: { data: { coverage: `done-${child}`, findings: { confirmed: [{ evidence: "仅凭左眼看清", suggestion: "与左眼失明设定核对" }], uncertain: [] }, sources: ["chapters/2.md"], limitations: [] } } }
      : { name: "skoob_read_chapter", arguments: { chapter: 2 } };
    else if (!results.length) tool = { name: "task", arguments: { context: "只读审校", tasks: ["CharacterReview", "TimelineReview", "ForeshadowReview"].map(name => ({ name, agent: "skoob-review", task: `WORKER_CHILD_${name}: Read chapter 2 and yield findings.` })) } };
    else if (!["CharacterReview", "TimelineReview", "ForeshadowReview"].every(name => JSON.stringify(body.messages).includes(`done-${name}`))) tool = { name: "wait", arguments: {} };
    else text = "联合审校已完成：第二章的左眼描写与人物设定冲突，时间线待核对。原文未改动。";
    const frame = (delta: unknown, reason: string | null = null) => `data: ${JSON.stringify({ id: `worker-${count}`, object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" }).end(frame({ role: "assistant", ...(tool ? { tool_calls: [{ index: 0, id: `worker-call-${count}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] } : { content: text }) })
      + frame({}, tool ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  });
  await new Promise<void>(accept => server.listen(0, "127.0.0.1", accept));
  const live = Boolean(process.env.SKOOB_OMP_LIVE_KEY);
  const model: Model<Api> = { id: live ? "deepseek-flash" : "fixture", name: "Selected", provider: "openai", api: "openai-completions",
    baseUrl: live ? process.env.SKOOB_OMP_LIVE_BASE_URL! : `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const input: AgentMessageInput = { sessionId, messageId: randomUUID(), parts: [{ type: "text", text: `请对 ${bookId} 第2章做 OMP 联合审校，参考第一章。` }],
    model: { service: live ? "gaotk" : "fixture", model: model.id }, creationStrategy: "fast", selectedAgentAssetIds: [], selectedSkillAssetIds: [], capabilityRefs: [] };
  const { runId } = await store.submitMessage(owner, input);
  const worker = new GeneralAgentWorker(store, {
    runAsOwner: async (_owner, action) => action(), authorizedEffects: async () => ["read", "private_write"],
    resolve: async () => ({ model, apiKey: "fixture-outer", projectRoot: root, language: "zh", pipeline: {} as never }),
    prepare: async lease => ({ systemPrompt: "按用户要求审校", capabilities: createChapterReviewTools({ lease, input, root, store, artifacts,
      selected: { model, apiKey: process.env.SKOOB_OMP_LIVE_KEY ?? "fixture" } }) }),
    // The outer routing turn is deterministic; the OMP parent and all three children use the real native HTTP path.
    streamFn: (_model, context) => {
      const called = context.messages.some(message => message.role === "toolResult");
      const output: AssistantMessage = { role: "assistant", model: model.id, provider: model.provider, api: model.api, timestamp: Date.now(),
        stopReason: called ? "stop" : "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: called ? [{ type: "text", text: "请查看审校工具的真实回执与报告。" }] : [{ type: "toolCall", id: "review-chapter", name: "review_chapter", arguments: { bookId, chapter: 2, contextFromChapter: 1 } }] };
      const stream = createAssistantMessageEventStream(); queueMicrotask(() => { stream.push({ type: "start", partial: output }); stream.push({ type: "done", reason: output.stopReason as "stop" | "toolUse", message: output }); stream.end(); }); return stream;
    },
  }, 1);
  try {
    // Keep this worker away from older test fixtures without modifying any production schema.
    await pool.query("UPDATE agent_run SET status='cancelled' WHERE slug<>$1 AND status='queued'", [runId]);
    await worker.tick(); await worker.waitForIdle();
    const snapshot = await store.readSnapshot(owner, sessionId);
    const calls = (await pool.query("SELECT tool,status,receipt FROM agent_tool_call WHERE run_id=$1", [runId])).rows;
    expect(calls, JSON.stringify(calls).slice(0, 3000)).toHaveLength(1);
    expect(calls[0].status, JSON.stringify(calls[0].receipt).slice(0, 3000)).toBe("succeeded");
    expect(snapshot.artifacts).toHaveLength(1); expect(snapshot.events.some(event => event.type === "artifact")).toBe(true);
    const report = await artifacts.read(owner, sessionId, snapshot.artifacts[0]!.id, 1);
    expect(report.bytes.toString()).toContain("联合审校");
    await expect(artifacts.read("foreign-owner", sessionId, snapshot.artifacts[0]!.id, 1)).rejects.toThrow();
    expect(await listChapters(bookId)).toEqual(before);
    expect(calls[0].receipt.details.model).toEqual(input.model);
    expect(calls[0].receipt.details.children).toHaveLength(3);
    const evidence = { live, model: input.model, root, bookId, sessionId, runId, artifact: snapshot.artifacts[0], calls: calls.map(call => ({ tool: call.tool, status: call.status })),
      usage: calls[0].receipt.details.usageTotals, report: report.bytes.toString() };
    await writeFile(join(root, "acceptance.json"), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ kind: live ? "gaotk-native-skoob-worker" : "fixture-native-skoob-worker", root, sessionId, runId, result: "PASS" }));
  } finally { await worker.stop(); delete process.env.SKOOB_CHAPTER_REVIEW_SESSIONS; server.closeAllConnections(); await new Promise<void>(accept => server.close(() => accept())); }
}, 420000);
