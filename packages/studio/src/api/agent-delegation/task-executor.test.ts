import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SkoobNativeTaskStart } from "@skoob/core";
import { ReviewEvidencePayloadJsonSchema } from "@skoob/core";
import { NATIVE_MEMORY_TOOLS, createEmptyMemoryReadSnapshot } from "@skoob/memory/native";

const accounting = vi.hoisted(() => ({ createdOptions: undefined as unknown, beforeCall: vi.fn(async () => {}), markDispatched: vi.fn(), cancelUnsent: vi.fn(async () => {}), finishCall: vi.fn(async () => {}), stopAccepting: vi.fn(), close: vi.fn(async () => {}) }));
vi.mock("./model-host.js", () => ({ createNativeModelHost: (options: unknown) => { accounting.createdOptions = options; return accounting; } }));
import { runNativeTask, readNativeTaskReceipt } from "./task-executor.js";

const servers: Server[] = [];
beforeEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); accounting.createdOptions = undefined; });
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

async function request(): Promise<SkoobNativeTaskStart> {
  return { type: "start", protocolVersion: 1, taskId: "host-task", attempt: 1, inputDigest: "f".repeat(64),
    directory: await mkdtemp(join(tmpdir(), "skoob-host-pipe-")), task: "Read chapter one, then yield a concise report.",
    systemPrompt: "HOST_SKOOB_REVIEW: preserve evidence, use only the supplied tools and yield.", tools: [{ name: "skoob_read_chapter",
      description: "Read an authorized chapter", parameters: { type: "object", properties: { chapter: { type: "integer" } }, required: ["chapter"] } }],
    model: { id: "host-selected", api: "openai-completions", baseUrl: "", contextWindow: 0, maxTokens: 2048, headers: { "User-Agent": "Skoob/1.3.5" } }, maxRuntimeMs: 2000 };
}

async function fixture(mode: "success" | "retry" | "cancel" | "length" | "denied" | "preflight" = "success",
  configure?: (invocation: SkoobNativeTaskStart) => void, yieldData: unknown = { summary: "source checked" },
  budget?: { reserve(logicalCallId: string): Promise<void>; settle(logicalCallId: string, outcome: unknown): Promise<void>; assertActive(): Promise<void> },
  authorizationError = "ledger denied") {
  const invocation = await request(); const controller = new AbortController(); const calls: unknown[] = [];
  configure?.(invocation);
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const piece of req) chunks.push(Buffer.from(piece));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")); calls.push(body);
    expect(accounting.beforeCall).toHaveBeenCalledTimes(calls.length);
    expect(req.headers.authorization).toBe("Bearer private-fixture-key");
    expect(req.headers["user-agent"]).toBe("Skoob/1.3.5");
    expect(body.model).toBe(invocation.model.id);
    expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name).sort()).toEqual(["skoob_read_chapter", "yield"]);
    if (mode === "cancel") { controller.abort(); return; }
    if (mode === "retry" && calls.length === 1) { res.writeHead(429, { "retry-after": "0" }); res.end('{"error":{"message":"retry fixture"}}'); return; }
    const hasTool = body.messages.some((message: { role: string }) => message.role === "tool");
    const tool = hasTool ? { name: "yield", arguments: { data: yieldData } }
      : { name: "skoob_read_chapter", arguments: { chapter: 1 } };
    const frame = (delta: unknown, reason: string | null = null, usage?: unknown) => `data: ${JSON.stringify({ id: `fixture-${calls.length}`, object: "chat.completion.chunk", model: invocation.model.id,
      choices: [{ index: 0, delta, finish_reason: reason }], ...(usage ? { usage } : {}) })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream", "x-client-request-id": `gateway-${calls.length}` });
    const truncated = mode === "length" && calls.length === 1;
    res.end(frame(truncated ? { role: "assistant", content: "incomplete output" } : { role: "assistant", tool_calls: [{ index: 0, id: `call-${calls.length}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] })
      + frame({}, truncated ? "length" : "tool_calls", { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }) + "data: [DONE]\n\n");
  });
  servers.push(server); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  invocation.model.baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  if (mode === "denied") accounting.beforeCall.mockRejectedValueOnce(new Error(authorizationError));
  const invoke = vi.fn(async () => ({ text: "Chapter one source", digest: "fixture" }));
  const result = await runNativeTask({ request: invocation, apiKey: mode === "preflight" ? "" : "private-fixture-key", service: "fixture", signal: controller.signal,
    ...(budget ? { budget } : {}),
    assertActive: async () => {}, invoke, onEvent: async event => {
      if (event.type === "result") expect(await readNativeTaskReceipt(invocation.directory, invocation)).toEqual(event.result);
    } });
  return { result, invocation, calls, invoke };
}

describe("Skoob shared task runtime", () => {
  it("reopens native Pi tasks without repeating a completed tool or model request", async () => {
    const first = await fixture();
    expect(first.result.status).toBe("completed");
    const file = join(first.invocation.directory, "native", `${first.invocation.taskId}.jsonl`);
    const entries = (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(entries.some(entry => entry.type === "message" && entry.message?.role === "toolResult")).toBe(true);
    expect(entries.some(entry => entry.type === "custom" && entry.customType === "skoob_yield")).toBe(true);
    const invoke = vi.fn();
    const recovered = await runNativeTask({ request: first.invocation, service: "fixture", apiKey: "private-fixture-key",
      signal: new AbortController().signal, assertActive: async () => {}, invoke });
    expect(recovered.status, recovered.error).toBe("completed");
    expect(recovered.result).toEqual(first.result.result);
    expect(invoke).not.toHaveBeenCalled();
    expect(first.calls).toHaveLength(2);
  });

  it.each(["completed", "ordinary-error", "uncertain"] as const)("recovers the unpaired original tool ID from the host ledger (%s)", async state => {
    const first = await fixture();
    const file = first.result.nativeSessionRef!;
    const rows = (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const assistantIndex = rows.findIndex(row => row.message?.role === "assistant");
    const call = rows[assistantIndex].message.content.find((item: { type: string }) => item.type === "toolCall");
    await writeFile(file, rows.slice(0, assistantIndex + 1).map(row => JSON.stringify(row)).join("\n") + "\n");
    const invoke = vi.fn(async () => {
      if (state === "uncertain") throw new Error("TOOL_RESULT_UNCERTAIN: 原外部请求已经发出");
      if (state === "ordinary-error") throw new Error("Chapter not found");
      return { source: "previous committed receipt" };
    });
    const result = await runNativeTask({ request: first.invocation, service: "fixture", apiKey: "private-fixture-key",
      signal: new AbortController().signal, assertActive: async () => {}, invoke,
      readAccounting: async () => ({ sequence: 4, requests: 2, usage: { input: 24, output: 8, totalTokens: 32, cacheRead: 0, cacheWrite: 0 } }) });
    expect(invoke).toHaveBeenCalledExactlyOnceWith(call.id, call.name, call.arguments, expect.any(AbortSignal));
    const entries = (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(entries.filter(entry => entry.message?.role === "user" && entry.message.generalMessageId)).toHaveLength(1);
    if (state === "uncertain") {
      expect(result.status).toBe("uncertain"); expect(accounting.beforeCall).toHaveBeenCalledTimes(2);
      expect(entries.some(entry => entry.message?.toolCallId === call.id)).toBe(false);
    } else {
      expect(result.status, result.error).toBe("completed");
      expect(accounting.beforeCall).toHaveBeenCalledTimes(3);
      expect(accounting.beforeCall).toHaveBeenLastCalledWith("model-3", first.invocation.model.id);
      expect(result.usage.totalTokens).toBe(48);
      expect(entries.find(entry => entry.message?.toolCallId === call.id).message).toMatchObject({ isError: state === "ordinary-error" });
    }
  });

  it("recovers a saved final answer without another model request or fabricated yield", async () => {
    const first = await fixture();
    const file = first.result.nativeSessionRef!;
    const rows = (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const assistantIndex = rows.findIndex(row => row.message?.role === "assistant");
    rows[assistantIndex].message = { ...rows[assistantIndex].message, content: [{ type: "text", text: "已收到的最终答复" }], stopReason: "stop" };
    await writeFile(file, rows.slice(0, assistantIndex + 1).map(row => JSON.stringify(row)).join("\n") + "\n");
    accounting.beforeCall.mockClear();
    const invoke = vi.fn();
    const result = await runNativeTask({ request: first.invocation, service: "fixture", apiKey: "fixture",
      signal: new AbortController().signal, assertActive: async () => {}, invoke });
    expect(result).toMatchObject({ status: "partial", output: "已收到的最终答复", usage: { totalTokens: 16 } });
    expect(accounting.beforeCall).not.toHaveBeenCalled(); expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps the recorded billing when the provider returned but the assistant reply is missing", async () => {
    const first = await fixture();
    const file = first.result.nativeSessionRef!;
    const rows = (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const assistantIndex = rows.findIndex(row => row.message?.role === "assistant");
    await writeFile(file, rows.slice(0, assistantIndex).map(row => JSON.stringify(row)).join("\n") + "\n");
    accounting.beforeCall.mockClear();
    const invoke = vi.fn();
    const receipt = await runNativeTask({ request: first.invocation, service: "fixture", apiKey: "fixture",
      signal: new AbortController().signal, assertActive: async () => {}, invoke,
      readAccounting: async () => ({ sequence: 2, requests: 1, lastTaskResponse: 1,
        usage: { input: 12, output: 4, totalTokens: 16, cacheRead: 0, cacheWrite: 0 } }) });
    expect(receipt).toMatchObject({ status: "uncertain", usage: { totalTokens: 16 }, error: expect.stringContaining("SUBTASK_MODEL_RESULT_UNCERTAIN") });
    expect(accounting.beforeCall).not.toHaveBeenCalled(); expect(invoke).not.toHaveBeenCalled();
  });

  it("persists a long-history summary and reuses it on the next invocation", async () => {
    const invocation = await request(); invocation.model.contextWindow = 6000;
    let summaries = 0; let requests = 0;
    const server = createServer(async (req, res) => {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); requests++;
      const summarize = !body.tools?.length; if (summarize) summaries++;
      const frame = (delta: unknown, reason: string | null = null) => `data: ${JSON.stringify({ id: `compact-${requests}`, object: "chat.completion.chunk", model: invocation.model.id, choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
      const delta = summarize ? { role: "assistant", content: "Historical evidence checked; preserve current scope and source citations." } : { role: "assistant", tool_calls: [{ index: 0, id: `compact-call-${requests}`, type: "function", function: { name: "yield", arguments: JSON.stringify({ data: { summary: "complete" } }) } }] };
      res.writeHead(200, { "content-type": "text/event-stream" }); res.end(frame(delta) + frame({}, summarize ? "stop" : "tool_calls") + "data: [DONE]\n\n");
    });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    invocation.model.baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const history = Array.from({ length: 25 }, (_, index) => ({ type: "message", id: `history-${index}`, parentId: index ? `history-${index - 1}` : null,
      message: { role: "user", content: `Original source ${index}: ` + "Historical evidence with source reference. ".repeat(70), timestamp: index } }));
    await mkdir(join(invocation.directory, "native"));
    const file = join(invocation.directory, "native", `${invocation.taskId}.jsonl`);
    const original = history.map(entry => JSON.stringify(entry)).join("\n") + "\n";
    await writeFile(file, original);
    const input = { request: invocation, apiKey: "fixture", service: "fixture", signal: new AbortController().signal, assertActive: async () => {}, invoke: async () => null };
    const first = await runNativeTask(input); expect(first.status, first.error).toBe("completed");
    expect(summaries).toBeGreaterThan(0); const firstSummaryCount = summaries;
    const checkpoint = await readFile(file, "utf8"); expect(checkpoint.startsWith(original)).toBe(true); expect(checkpoint).toContain("skoob_context_compaction");
    const second = await runNativeTask({ ...input, request: { ...invocation, task: "Continue with the same constraints." } });
    expect(second.status, second.error).toBe("completed"); expect(summaries).toBe(firstSummaryCount);
  });

  it("uses the selected Responses API and accounts each physical request", async () => {
    const invocation = await request(); const bodies: any[] = [];
    invocation.model.api = "openai-responses";
    const server = createServer(async (req, res) => {
      let raw = ""; for await (const chunk of req) raw += chunk;
      bodies.push(JSON.parse(raw)); expect(req.url).toBe("/v1/responses");
      const item = { id: "fc_1", type: "function_call", call_id: "call_1", name: "yield", arguments: JSON.stringify({ data: { summary: "Responses complete" } }), status: "completed" };
      const events = [{ type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20, input_tokens_details: { cached_tokens: 0 } } } }];
      res.writeHead(200, { "content-type": "text/event-stream", "x-client-request-id": "response-gateway" });
      res.end(events.map(value => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`).join(""));
    });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    invocation.model.baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const result = await runNativeTask({ request: invocation, apiKey: "fixture", service: "fixture", signal: new AbortController().signal,
      assertActive: async () => {}, invoke: async () => null });
    expect(result.status, result.error).toBe("completed");
    expect(result.result).toEqual({ summary: "Responses complete" });
    expect(bodies).toHaveLength(1); expect(bodies[0].model).toBe("host-selected");
    expect(result.usage).toMatchObject({ input: 15, output: 5, totalTokens: 20 });
    expect(accounting.finishCall).toHaveBeenCalledWith("model-1", expect.objectContaining({ gatewayRequestId: "response-gateway" }));
  });

  it("rejects an unbound native memory channel before starting a model request", async () => {
    const invocation = await request();
    invocation.memoryBinding = { version: 1, snapshotDigest: "a".repeat(64) };
    const input = { request: invocation, apiKey: "fixture", service: "fixture", signal: new AbortController().signal,
      assertActive: async () => {}, invoke: async () => null };
    await expect(runNativeTask(input)).rejects.toThrow("SUBTASK_MEMORY_BINDING_REQUIRED");
    await expect(runNativeTask({ ...input, memory: { binding: invocation.memoryBinding, invoke: async () => null } }))
      .rejects.toThrow("SUBTASK_MEMORY_BINDING_REQUIRED");
    expect(accounting.beforeCall).not.toHaveBeenCalled();
  });

  it("forwards the invocation budget object to native model accounting", async () => {
    const budget = { reserve: vi.fn(async () => {}), settle: vi.fn(async () => {}), assertActive: vi.fn(async () => {}) };
    const { result } = await fixture("success", undefined, undefined, budget);
    expect(result.status).toBe("completed");
    expect(accounting.createdOptions).toMatchObject({ budget });
  });

  it("advertises the complete P3 draft-2020 schema and accepts terminal data without type or finish", async () => {
    const report = { observations: [], missing: [], disagreements: [] };
    const { result, calls } = await fixture("success", invocation => {
      invocation.model.id = "deepseek-flash"; invocation.model.reasoning = false;
      invocation.model.requestOptions = { thinkingLevel: "off", payloadPatch: { thinking: { type: "disabled" } } };
      invocation.outputSchema = ReviewEvidencePayloadJsonSchema as Record<string, unknown>;
    }, report);
    expect(result.status, result.error).toBe("completed"); expect(result.result).toEqual(report);
    expect(calls).toHaveLength(2);
    for (const raw of calls) {
      const body = raw as { tools: Array<{ function: { name: string; description: string; parameters: Record<string, any> } }> };
      const tool = body.tools.find(tool => tool.function.name === "yield")!.function;
      const params = tool.parameters;
      expect(Object.keys(params.properties).sort()).toEqual(["data", "error", "type"]);
      const data = params.properties.data;
      const complete = (data.anyOf ?? [data]).find((schema: Record<string, any>) => schema.properties?.observations);
      // Non-strict provider projection omits closure keywords; native and host validators retain the original closed schema.
      expect(complete).toMatchObject({ type: "object",
        required: ["observations", "missing", "disagreements"],
        properties: { observations: { type: "array", items: { type: "object",
          required: ["description", "repairScope", "quotes"], properties: {
            description: { type: "string" }, repairScope: { enum: ["local", "structural", "unknown"] },
            quotes: { type: "array", items: { type: "object",
              required: ["sourceId", "sha256", "start", "end", "quote"], properties: {
                sourceId: { type: "string" }, sha256: { type: "string" }, start: { type: "integer" }, end: { type: "integer" }, quote: { type: "string" },
              } } },
          } } }, missing: { type: "array", items: { type: "string" } }, disagreements: { type: "array", items: { type: "string" } } } });
      expect(tool.description).toContain("Omit `type`");
      expect(JSON.stringify(params)).not.toMatch(/schema processing failed|schema invalid|no schema specified/);
    }
  });

  it("replaces coding policy with exact Skoob rules and full frozen context while retaining the native yield protocol", async () => {
    const systemPrompt = "  SKOOB_REVIEW_RULES_START\n只核对人物和时间线；允许零观察，不得改稿。\nSKOOB_REVIEW_RULES_END  ";
    const context = "\nFROZEN_CONTEXT_START\n" + "保留原文 \"引用\" 😀 👩🏽‍🔬 é\n".repeat(300)
      + "FROZEN_CONTEXT_END\n ";
    const { result, calls, invoke } = await fixture("success", invocation => {
      invocation.systemPrompt = systemPrompt; invocation.context = context;
    });
    expect(result.status, result.error).toBe("completed"); expect(result.result).toEqual({ summary: "source checked" });
    expect(calls).toHaveLength(2); expect(invoke).toHaveBeenCalledTimes(1);
    for (const raw of calls) {
      const body = raw as { messages: Array<{ role: string; content: string }>; tools: Array<{ function: { name: string; description: string } }> };
      const policy = body.messages.filter(message => ["system", "developer"].includes(message.role)).map(message => message.content).join("\n\n");
      expect(policy).toContain(systemPrompt); expect(policy).toContain(context);
      const yieldTool = body.tools.find(tool => tool.function.name === "yield")!;
      expect(yieldTool.function.description).toContain("Submit subagent output");
      expect(policy).toContain(yieldTool.function.description);
      expect(policy).not.toMatch(/omp's trusted coding assistant|# Engineering|§ Coop|Project-wide validation|smoke run|NEVER settle for plausibility|ticket is closed/);
    }
  });

  it("applies the host DeepSeek off patch even when selected reasoning=false, preserving actual temperature and output limit", async () => {
    const { result, calls } = await fixture("success", invocation => {
      invocation.model.id = "deepseek-flash";
      invocation.model.reasoning = false;
      invocation.model.maxTokens = 16384;
      invocation.model.requestOptions = { thinkingLevel: "off", temperature: 0.3, maxTokens: 24576,
        payloadPatch: { thinking: { type: "disabled" } } };
    });
    expect(result.status).toBe("completed"); expect(calls).toHaveLength(2);
    for (const raw of calls) {
      const body = raw as Record<string, unknown>;
      expect(body).toMatchObject({ model: "deepseek-flash", thinking: { type: "disabled" }, temperature: 0.3 });
      expect(body.max_tokens ?? body.max_completion_tokens).toBe(24576);
      expect(body.reasoning_effort).not.toBe("high");
    }
  });

  it.each(["inherit", "medium"] as const)("does not turn legacy host %s metadata into a platform thinking effort", async thinkingLevel => {
    const { result, calls } = await fixture("success", invocation => {
      invocation.model.reasoning = true;
      invocation.model.requestOptions = { thinkingLevel, temperature: 0.6, maxTokens: 1800,
        ...(thinkingLevel === "medium" ? { thinkingBudget: 1200 } : {}) };
    });
    expect(result.status).toBe("completed");
    for (const raw of calls) {
      const body = raw as Record<string, unknown>;
      expect(body.temperature).toBe(0.6); expect(body.max_tokens ?? body.max_completion_tokens).toBe(1800);
      expect(body.reasoning_effort).toBeUndefined();
      expect(body.thinking).not.toEqual({ type: "disabled" });
    }
  });

  it.each([
    {},
    { supportsDeveloperRole: false },
    { supportsDeveloperRole: false, maxTokensField: "max_completion_tokens", thinkingFormat: "deepseek" },
  ])("merges sparse compatibility into native defaults while retaining explicit fields: %j", async compat => {
    const { result, calls } = await fixture("success", invocation => {
      invocation.model.id = "deepseek-flash"; invocation.model.reasoning = false;
      invocation.model.compat = compat;
      invocation.model.requestOptions = { thinkingLevel: "off", temperature: 0.3, maxTokens: 1800,
        payloadPatch: { thinking: { type: "disabled" } } };
    });
    expect(result.status).toBe("completed"); expect(calls).toHaveLength(2);
    for (const raw of calls) {
      const body = raw as Record<string, unknown>;
      expect(body).toMatchObject({ model: "deepseek-flash", temperature: 0.3, thinking: { type: "disabled" } });
      expect(body.max_tokens ?? body.max_completion_tokens).toBe(1800);
      if ("maxTokensField" in compat) { expect(body.max_completion_tokens).toBe(1800); expect(body.max_tokens).toBeUndefined(); }
      if ("supportsDeveloperRole" in compat) {
        const messages = body.messages as Array<{ role: string }>;
        expect(messages.some(message => message.role === "system")).toBe(true);
        expect(messages.some(message => message.role === "developer")).toBe(false);
      }
    }
  });

  it.each(["model", "tools", "messages", "api_key", "headers"])("rejects a host policy patch overriding %s before any paid request", async field => {
    const { result, calls } = await fixture("success", invocation => {
      invocation.model.requestOptions = { thinkingLevel: "off", payloadPatch: { [field]: "forged" } };
    });
    expect(result.status).toBe("failed"); expect(calls).toHaveLength(0);
    expect(result.error).toContain("Unsupported host request policy field");
    expect(accounting.beforeCall).not.toHaveBeenCalled();
  });

  it("preserves an explicitly enabled numeric thinking budget through the native Anthropic transport", async () => {
    const invocation = await request(); const calls: Record<string, unknown>[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const piece of req) chunks.push(Buffer.from(piece));
      calls.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const event = (type: string, value: unknown) => `event: ${type}\ndata: ${JSON.stringify({ type, ...(value as object) })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(event("message_start", { message: { id: "anthropic-fixture", type: "message", role: "assistant", model: invocation.model.id,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } })
        + event("content_block_start", { index: 0, content_block: { type: "tool_use", id: "yield-1", name: "yield", input: {} } })
        + event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ data: "budget preserved" }) } })
        + event("content_block_stop", { index: 0 })
        + event("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 4 } })
        + event("message_stop", {}));
    });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    invocation.model = { id: "claude-fixture", api: "anthropic-messages", reasoning: true, contextWindow: 32000, maxTokens: 16384,
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      requestOptions: { thinkingLevel: "inherit", payloadPatch: { thinking: { type: "enabled", budget_tokens: 1234 } }, maxTokens: 8192 } };
    invocation.tools = []; invocation.outputSchema = { type: "string", minLength: 1 };
    const result = await runNativeTask({ request: invocation, apiKey: "private-fixture-key", service: "fixture",
      signal: new AbortController().signal, assertActive: async () => {}, invoke: async () => { throw new Error("No host tools"); } });
    expect(result.status, result.error ?? result.output).toBe("completed"); expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ model: "claude-fixture", thinking: { type: "enabled", budget_tokens: 1234 } });
    expect(accounting.beforeCall).toHaveBeenCalledTimes(1); expect(accounting.finishCall).toHaveBeenCalledTimes(1);
  });

  it("runs the in-process task, accounts each request and recovers the same durable receipt", async () => {
    const { result, invocation, calls, invoke } = await fixture();
    expect(result.status).toBe("completed"); expect(result.result).toEqual({ summary: "source checked" });
    expect(calls).toHaveLength(2); expect(invoke).toHaveBeenCalledTimes(1);
    expect(accounting.finishCall).toHaveBeenCalledTimes(2);
    expect(accounting.close).toHaveBeenCalledTimes(1);
    expect(result.nativeSessionRef).toBeTruthy();
    expect(await readFile(result.nativeSessionRef!, "utf8")).toContain("skoob_read_chapter");
    const restored = await readNativeTaskReceipt(invocation.directory, invocation);
    expect(restored).toEqual(result);
    expect(await readNativeTaskReceipt(invocation.directory, { ...invocation, inputDigest: "0".repeat(64) })).toBeNull();
    const saved = await readFile(join(invocation.directory, "validated-result.json"), "utf8");
    expect(saved).not.toContain("private-fixture-key");
    expect(JSON.parse(saved)).toMatchObject({ taskId: invocation.taskId, inputDigest: invocation.inputDigest, attempt: 1, protocolVersion: 1 });
  });

  it.each(["retry", "cancel", "length", "denied", "preflight"] as const)("preserves %s execution/accounting semantics", async mode => {
    const { result, calls } = await fixture(mode);
    expect(accounting.finishCall).toHaveBeenCalledTimes(calls.length);
    if (mode === "retry" || mode === "length") { expect(result.status).toBe("completed"); expect(calls).toHaveLength(3); }
    else expect(result.status).not.toBe("completed");
    if (mode === "cancel") expect(result.status).toBe("cancelled");
    if (mode === "denied") { expect(calls).toHaveLength(0); expect(result.status).toBe("failed"); }
    if (mode === "preflight") { expect(calls).toHaveLength(0); expect(result.nativeSessionRef).toBeUndefined(); }
    if (mode === "length") expect(accounting.finishCall.mock.calls.some((args: unknown[]) => (args[1] as { stopReason: string })?.stopReason === "length")).toBe(true);
  });

  it("keeps allowlisted budget rejection codes in the native authorization error", async () => {
    const { result, calls } = await fixture("denied", undefined, undefined, undefined, "BUDGET_TOKEN_LIMIT");
    expect(result.status).toBe("failed");
    expect(result.error).toContain("BUDGET_TOKEN_LIMIT");
    expect(calls).toHaveLength(0);
  });

  it("preserves validated provider usage when budget settlement fails", async () => {
    accounting.finishCall.mockRejectedValueOnce(new Error("budget settlement unavailable"));
    accounting.close.mockRejectedValueOnce(new Error("budget settlement unavailable"));
    const { result, invocation } = await fixture();
    expect(result.status).toBe("uncertain");
    expect(result.usage).toMatchObject({ input: 12, output: 4, totalTokens: 16 });
    expect(await readNativeTaskReceipt(invocation.directory, invocation)).toBeNull();
  });
});


describe("in-process executor trust boundary", () => {
  it.each(["read-cancel", "child-timeout", "memory-cancel"] as const)("settles accounting and preserves raw history when %s ignores cancellation", async mode => {
    const invocation = await request(); const controller = new AbortController();
    let started!: () => void; const entered = new Promise<void>(resolve => { started = resolve; });
    let release!: (value: any) => void; const stuck = new Promise<any>(resolve => { release = resolve; });
    const hostInvoke = vi.fn(() => { started(); return stuck; });
    const child = mode === "child-timeout";
    const memory = mode === "memory-cancel";
    const snapshot = createEmptyMemoryReadSnapshot({ ownerId: "owner", domain: "task", domainId: "task", branchKey: "main" });
    if (memory) {
      invocation.memoryBinding = { version: 1, snapshotDigest: snapshot.digest };
      invocation.contextPacket = { memoryLifecycle: 1, memory: snapshot } as NonNullable<SkoobNativeTaskStart["contextPacket"]>;
      invocation.tools = [...invocation.tools, ...NATIVE_MEMORY_TOOLS];
    }
    const sessionInvoke = vi.fn(async (operation: any) => operation.op === "readFull" ? null : undefined);
    if (child) {
      invocation.maxRuntimeMs = 250;
      invocation.sessionBinding = { id: "binding", logicalSessionId: "logical", epoch: 1, path: "/scoped/session.jsonl" };
      invocation.contextPacket = {} as NonNullable<SkoobNativeTaskStart["contextPacket"]>;
      invocation.subtaskBinding = { version: 1, depth: 0, maxDepth: 1, agentName: "skoob-task" };
    }
    const server = createServer(async (req, res) => {
      for await (const _chunk of req) { /* Consume the actual model request. */ }
      const tool = child ? { name: "task", arguments: { agent: "skoob-task", task: "Read source", name: "child" } } : memory ? { name: "recall", arguments: { mode: "sources" } } : { name: "skoob_read_chapter", arguments: { chapter: 1 } };
      const frame = (delta: unknown, reason: string | null = null, usage?: unknown) => `data: ${JSON.stringify({ id: "blocked", object: "chat.completion.chunk", model: invocation.model.id, choices: [{ index: 0, delta, finish_reason: reason }], ...(usage ? { usage } : {}) })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(frame({ role: "assistant", tool_calls: [{ index: 0, id: "blocked-call", type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] })
        + frame({}, "tool_calls", { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }) + "data: [DONE]\n\n");
    });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    invocation.model.baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const running = runNativeTask({ request: invocation, apiKey: "fixture", service: "fixture", signal: controller.signal,
      assertActive: async () => {}, invoke: hostInvoke,
      ...(memory ? { memory: { binding: invocation.memoryBinding!, invoke: async (_id: string, operation: any) => operation.op === "prepare" ? { snapshotDigest: snapshot.digest, context: "" } : hostInvoke() } } : {}),
      ...(child ? { subtask: { binding: invocation.subtaskBinding!, invoke: hostInvoke }, session: { invoke: sessionInvoke, validateReference: async () => {} } as any } : {}),
    });
    await Promise.race([entered, running.then(() => { throw new Error("Task ended before the host operation started"); })]);
    if (!child) controller.abort(new Error("Cancelled by test"));
    const result = await Promise.race([running, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Cancellation remained blocked")), 500))]);
    expect(result.status).toBe(child ? "failed" : "cancelled");
    expect(result.usage.totalTokens).toBe(16); expect(result.nativeSessionRef).toBeUndefined();
    expect(accounting.finishCall).toHaveBeenCalledTimes(1); expect(accounting.close).toHaveBeenCalledOnce();
    expect(await readNativeTaskReceipt(invocation.directory, invocation)).toEqual(result);
    if (child) {
      expect(sessionInvoke.mock.calls.some(([operation]) =>
        (operation.op === "append" && operation.line.includes("blocked-call"))
        || (operation.op === "writeFull" && operation.content.includes("blocked-call")),
      )).toBe(true);
      expect(sessionInvoke.mock.calls.some(([operation]) => operation.op === "checkpoint")).toBe(false);
    } else {
      const raw = await readFile(join(invocation.directory, "native", `${invocation.taskId}.jsonl`), "utf8");
      expect(raw).toContain("blocked-call");
    }
    const persisted = await readFile(join(invocation.directory, "validated-result.json"), "utf8");
    // A late host outcome must not replay the tool or rewrite the cancelled task receipt.
    release({ status: "completed" }); await new Promise(resolve => setTimeout(resolve, 0));
    expect(await readFile(join(invocation.directory, "validated-result.json"), "utf8")).toBe(persisted);
    expect(hostInvoke).toHaveBeenCalledOnce();
  });

  it.each(["session-open", "session-append", "model-event", "model-result-event"] as const)("ends cancellation when %s persistence never responds", async mode => {
    const invocation = await request();
    invocation.model.baseUrl = "http://127.0.0.1:1/v1";
    if (mode === "model-result-event") {
      const server = createServer(async (req, res) => {
        for await (const _chunk of req) { /* Consume fixture model request. */ }
        const frame = (delta: unknown, finish_reason: string | null = null, usage?: unknown) => `data: ${JSON.stringify({ id: "result-event", object: "chat.completion.chunk", model: invocation.model.id,
          choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })}\n\n`;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(frame({ role: "assistant", content: "Known response" }) + frame({}, "stop", { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }) + "data: [DONE]\n\n");
      });
      servers.push(server); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      invocation.model.baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    }
    invocation.sessionBinding = { id: "binding", logicalSessionId: "logical", epoch: 1, path: "/scoped/session.jsonl" };
    invocation.contextPacket = {} as NonNullable<SkoobNativeTaskStart["contextPacket"]>;
    const controller = new AbortController();
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const sessionInvoke = vi.fn(async (operation: any) => {
      if ((mode === "session-open" && operation.op === "readFull")
        || (mode === "session-append" && ((operation.op === "append" && operation.line.includes('"role":"user"')) || (operation.op === "writeFull" && operation.content.includes('"role":"user"'))))) {
        started(); await held;
      }
      return operation.op === "readFull" ? null : undefined;
    });
    const running = runNativeTask({ request: invocation, apiKey: "fixture", service: "fixture", signal: controller.signal,
      assertActive: async () => {}, invoke: async () => null,
      session: { invoke: sessionInvoke, validateReference: async () => {} } as any,
      onEvent: async event => { if (mode === "model-event" && event.type === "model_request" || mode === "model-result-event" && event.type === "model_result") { started(); await held; } },
    });
    await Promise.race([entered, running.then(result => { throw new Error(`Ended before persistence: ${result.error}`); })]);
    controller.abort(new Error("Cancel held persistence"));
    const result = await Promise.race([running, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Persistence cancellation remained blocked")), 500))]);
    expect(result.status).toBe("cancelled");
    expect(result.nativeSessionRef).toBeUndefined();
    expect(accounting.close).toHaveBeenCalledOnce();
    expect(sessionInvoke.mock.calls.some(([operation]) => operation.op === "checkpoint")).toBe(false);
    if (mode === "model-result-event") {
      expect(result.usage.totalTokens).toBe(16);
      expect(accounting.finishCall).toHaveBeenCalledExactlyOnceWith("model-1", expect.objectContaining({ usage: expect.objectContaining({ totalTokens: 16 }), stopReason: "stop" }));
    }
    const writes = sessionInvoke.mock.calls.length;
    release(); await new Promise(resolve => setTimeout(resolve, 5));
    expect(sessionInvoke).toHaveBeenCalledTimes(writes);
    expect(await readNativeTaskReceipt(invocation.directory, invocation)).toEqual(result);
  });

  it("ignores retired OMP repo and binary environment overrides", async () => {
    vi.stubEnv("SKOOB_OMP_REPO_ROOT", "/does/not/exist");
    vi.stubEnv("SKOOB_OMP_BUN", "/does/not/exist");
    const { result, calls } = await fixture();
    expect(result.status).toBe("completed"); expect(calls).toHaveLength(2);
  });

  it("cancels promptly while financial authorization is pending without dispatching HTTP", async () => {
    const invocation = await request();
    invocation.model.baseUrl = "http://127.0.0.1:1/v1";
    const controller = new AbortController();
    let release!: () => void;
    accounting.beforeCall.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const running = runNativeTask({ request: invocation, apiKey: "fixture", service: "fixture", signal: controller.signal,
      assertActive: async () => {}, invoke: async () => null });
    await vi.waitFor(() => expect(accounting.beforeCall).toHaveBeenCalledTimes(1));
    controller.abort();
    const result = await running;
    release();
    expect(result.status).toBe("cancelled");
    expect(accounting.markDispatched).not.toHaveBeenCalled();
    expect(accounting.cancelUnsent).toHaveBeenCalledWith("model-1");
    expect(accounting.stopAccepting).toHaveBeenCalledTimes(1);
  });
});
