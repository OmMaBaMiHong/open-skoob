import { describe, expect, it } from "vitest";
import { guardedStreamSimple, withFatalResponsesNotRetried } from "../agent/runtime/model-stream.js";
import { withLlmCallScope } from "../llm/call-log.js";

const respond = (status: number, body: string) => withFatalResponsesNotRetried(async () => new Response(body, { status }));

describe("provider in-call retry only for transient responses", () => {
  it.each([{ workflowId: "retry-owner" }, { retryOwner: "agent" as const }])("makes one physical request per durable task attempt %j", async scope => {
    let requests = 0;
    const model = { id: "fixture", name: "Fixture", provider: "fixture", api: "openai-completions" as const,
      baseUrl: "https://unused.invalid/v1", reasoning: false, input: ["text" as const], contextWindow: 128000, maxTokens: 1000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    const message = await withLlmCallScope(scope, () => guardedStreamSimple(model,
      { messages: [{ role: "user", content: "ping", timestamp: Date.now() }] },
      { apiKey: "fixture", fetch: async () => { requests++; return new Response('503 Service Unavailable', { status: 503 }); } }).result());
    expect(message.stopReason).toBe("error");
    expect(requests).toBe(1);
  });
  it.each([
    [429, '{"code":"USAGE_LIMIT_EXCEEDED","message":"套餐额度已用完。"}'],
    [403, '{"code":"GROUP_DISABLED"}'],
    [500, "Internal Server Error"],
  ])("marks HTTP %i as not retryable and keeps the body", async (status, body) => {
    const response = await respond(status, body)("https://gateway.test/v1");
    expect(response.status).toBe(status);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(await response.text()).toBe(body);
  });

  it.each([[429, "Too Many Requests"], [503, "Service Unavailable"], [200, "ok"]])("leaves HTTP %i untouched", async (status, body) => {
    const response = await respond(status, body)("https://gateway.test/v1");
    expect(response.headers.has("x-should-retry")).toBe(false);
  });
});
