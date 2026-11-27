import { createServer, type Server } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runChapterReview, type ReviewInvocation } from "./review-runtime.js";

const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } });
async function fixture(incomplete = false, parentRead = false) {
  let calls = 0;
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); calls++;
    const users = body.messages.filter((message: any) => message.role === "user").map((message: any) => JSON.stringify(message.content)).join("\n");
    const child = /CHILD_(\w+)/.exec(users)?.[1];
    const results = body.messages.filter((message: any) => message.role === "tool");
    let tool: { name: string; arguments: unknown } | undefined;
    if (parentRead) tool = { name: "skoob_read_chapter", arguments: { chapter: 2 } };
    else if (child) tool = results.length ? { name: "yield", arguments: { data: { summary: `done-${child}` } } }
      : { name: "skoob_read_chapter", arguments: { chapter: 2 } };
    else if (!results.length) tool = { name: "task", arguments: { context: "Scope", tasks: ["CharacterReview", "TimelineReview", "ForeshadowReview"].map(name => ({ name, agent: "skoob-review", task: `CHILD_${name}: review chapter 2` })) } };
    else if (!results.some((result: any) => result.name === "wait" || JSON.stringify(result).includes("done-CharacterReview"))) tool = { name: "wait", arguments: {} };
    const frame = (delta: unknown, reason: string | null = null, usage?: unknown) => `data: ${JSON.stringify({ id: `fixture-${calls}`, object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta, finish_reason: reason }], ...(usage ? { usage } : {}) })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(frame({ role: "assistant", ...(tool ? { tool_calls: [{ index: 0, id: `call-${calls}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] } : { content: "Evidence-based review completed." }) })
      + frame({}, tool ? "tool_calls" : "stop", { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }) + "data: [DONE]\n\n");
  });
  servers.push(server); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const input: ReviewInvocation = { root: await mkdtemp(join(tmpdir(), "skoob-review-runtime-")), ownerId: "owner", sessionId: "session", runId: "run", callId: "review",
    model: { id: "fixture", api: "openai-completions", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, contextWindow: 32000, maxTokens: 2048, reasoning: false },
    apiKey: "fixture", prompt: "Dispatch three reviewers and summarize their reports", identity: { book: "bound-book" }, chapter: 2,
    assertActive: async () => {}, progress: () => {}, invoke: vi.fn(async () => ({ chapter: 2, offset: 0, nextOffset: incomplete ? 500 : null, text: "Original chapter evidence" })) };
  return { input, calls: () => calls };
}
it("retains three child receipts, actual usage and idempotent replay without another model request", async () => {
  const { input, calls } = await fixture();
  const result = await runChapterReview(input);
  expect(result.status, result.error).toBe("succeeded"); expect(result.children).toHaveLength(3);
  expect(result.children.every(child => child.nativeStatus === "completed" && child.reads[0]?.tool === "skoob_read_chapter")).toBe(true);
  expect(result.usage).toHaveLength(calls()); expect(result.usage.every(call => call.usage.totalTokens === 15)).toBe(true);
  const originalCalls = calls(); expect(await runChapterReview(input)).toEqual(result); expect(calls()).toBe(originalCalls);
  await expect(runChapterReview({ ...input, prompt: "changed" })).rejects.toThrow("同一审校任务不能更换输入或模型");
});
it("fails completion when reviewers yield before reading all chapter pages", async () => {
  const { input } = await fixture(true);
  const result = await runChapterReview(input);
  expect(result.status).toBe("failed"); expect(result.error).toContain("三个成功读取资料");
  expect(result.children).toHaveLength(3); expect(result.children.every(child => child.result !== null)).toBe(true);
});

it.each([true, false])("cancels an unresponsive review read without hanging parent or child drain (parent=%s)", async parentRead => {
  const { input, calls } = await fixture(false, parentRead);
  const controller = new AbortController(); input.signal = controller.signal;
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  input.invoke = vi.fn(() => { entered(); return new Promise<never>(() => {}); });
  const running = runChapterReview(input);
  await started; controller.abort(new Error("Review cancelled"));
  const result = await Promise.race([running, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Review cancellation remained blocked")), 500))]);
  expect(result.status).toBe("cancelled"); expect(result.usage.length).toBeGreaterThan(0);
  expect(result.children.every(child => child.nativeStatus !== "completed")).toBe(true);
  const count = calls(); expect(await runChapterReview({ ...input, signal: undefined })).toEqual(result); expect(calls()).toBe(count);
});
