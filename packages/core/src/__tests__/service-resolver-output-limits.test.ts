import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guardedStreamSimple } from "../agent/runtime/model-stream.js";
import { resolveServiceModel } from "../llm/service-resolver.js";
import * as endpoints from "../llm/providers/index.js";
import { withRequestThinkingOverride } from "../llm/thinking-policy.js";
import { clearCredentials, stubCredentials } from "./helpers/stub-credentials.js";

vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => ({
  ...await importOriginal<typeof import("@earendil-works/pi-ai/compat")>(),
  getModel: vi.fn((_provider: string, modelId: string) => modelId === "known-claude" ? {
    id: modelId, name: modelId, api: "anthropic-messages", provider: "anthropic",
    baseUrl: "https://api.anthropic.com", reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 32768,
  } : undefined),
}));

function anthropicResponse(): Response {
  const event = (type: string, value: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
  return new Response(event("message_start", { message: { id: "fixture", type: "message", role: "assistant", model: "fixture", content: [], stop_reason: null, usage: { input_tokens: 2, output_tokens: 1 } } })
    + event("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
    + event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "complete" } })
    + event("content_block_stop", { index: 0 })
    + event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } })
    + event("message_stop", {}), { headers: { "content-type": "text/event-stream" } });
}

describe("resolved model output capability at the Agent stream boundary", () => {
  beforeEach(() => stubCredentials({ anthropic: "fixture", minimax: "fixture" }));
  afterEach(() => { clearCredentials(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  async function send(model: Awaited<ReturnType<typeof resolveServiceModel>>["model"], maxTokens?: number) {
    const bodies: Record<string, unknown>[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return anthropicResponse();
    });
    vi.stubGlobal("fetch", fetch);
    const answer = await withRequestThinkingOverride(false, () => guardedStreamSimple(model, {
      messages: [{ role: "user", content: "Return the complete answer", timestamp: 1 }],
    }, { apiKey: "fixture", ...(maxTokens === undefined ? {} : { maxTokens }) })).result();
    return { answer, bodies, fetch };
  }

  it("does not turn unknown SDK metadata into an original Anthropic output limit", async () => {
    const { model } = await resolveServiceModel("anthropic", "unknown-claude", "/tmp");
    const result = await send(model);

    expect(result.answer.stopReason).toBe("error");
    expect(result.answer.errorMessage).toContain("MODEL_CONFIGURATION_MISSING");
    expect(result.answer.errorMessage).toContain("max_tokens");
    expect(result.fetch).not.toHaveBeenCalled();
    expect(model).toMatchObject({ maxTokens: 16384, outputLimitKnown: false });
  });

  it("omits unknown SDK metadata on the compatible Anthropic wire", async () => {
    const { model } = await resolveServiceModel("anthropic", "unknown-claude", "/tmp", "https://relay.invalid");
    const result = await send(model);

    expect(result.answer.stopReason, result.answer.errorMessage).toBe("stop");
    expect(result.bodies).toHaveLength(1);
    expect(result.bodies[0]).not.toHaveProperty("max_tokens");
    expect(model).toHaveProperty("outputLimitKnown", false);
  });

  it("preserves an explicit output limit for an unknown model", async () => {
    const { model } = await resolveServiceModel("anthropic", "unknown-claude", "/tmp");
    const result = await send(model, 50000);

    expect(result.answer.stopReason, result.answer.errorMessage).toBe("stop");
    expect(result.bodies[0]).toHaveProperty("max_tokens", 50000);
  });

  it("retains a known Pi catalog capability for a protocol-required field", async () => {
    const { model } = await resolveServiceModel("anthropic", "known-claude", "/tmp");
    const result = await send(model);

    expect(result.answer.stopReason, result.answer.errorMessage).toBe("stop");
    expect(result.bodies[0]).toHaveProperty("max_tokens", 32768);
    expect(model).toHaveProperty("outputLimitKnown", true);
  });

  it("retains endpoint capability metadata when the Pi catalog has no entry", async () => {
    vi.spyOn(endpoints, "getEndpoint").mockReturnValue({ id: "minimax", label: "fixture", api: "openai-completions", baseUrl: "https://fixture.invalid",
      models: [{ id: "endpoint-model", contextWindowTokens: 200000, maxOutput: 49152 }] });

    const { model } = await resolveServiceModel("minimax", "endpoint-model", "/tmp");

    expect(model).toMatchObject({ maxTokens: 49152, outputLimitKnown: true });
  });
});
