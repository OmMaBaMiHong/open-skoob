import { beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LLMClient } from "@skoob/core";
import { fetchWithProxy } from "../../../core/src/utils/proxy-fetch.js";
import { createStudioLlmGateway } from "./studio-llm-gateway.js";
import { WonderwallService } from "../../../engines/tianyan/src/wonderwall/wonderwall.service.js";
import { chatCompletion } from "../../../core/src/llm/provider.js";

vi.mock("../../../core/src/utils/proxy-fetch.js", () => ({ fetchWithProxy: vi.fn() }));
vi.mock("@xenova/transformers", () => ({ pipeline: async () => { throw new Error("No model downloads in tests"); } }));
const client: LLMClient = {
  provider: "openai", service: "custom", configSource: "studio", apiFormat: "chat", stream: false, _apiKey: "fixture",
  defaults: { temperature: 0.7, maxTokens: 4096, thinkingBudget: 0, extra: {} },
  _piModel: { id: "selected-model", name: "selected-model", api: "openai-completions", provider: "openai", baseUrl: "https://fixture.invalid/v1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 },
};
const tools = { create_post: { description: "One story action", parameters: z.object({ content: z.string().min(1) }) } };
beforeEach(() => vi.mocked(fetchWithProxy).mockReset());

it.each([true, false])("does not present reasoning-only output as the written answer (stream=%s)", async stream => {
  vi.mocked(fetchWithProxy).mockImplementation(async (_url, init) => {
    if (!init?.body) return new Response('{"data":[]}');
    const choice = { [stream ? "delta" : "message"]: { reasoning_content: "内部思考".repeat(1500) }, finish_reason: "length" };
    return new Response(stream ? `data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n` : JSON.stringify({ choices: [choice] }));
  });
  await expect(chatCompletion({ ...client, stream }, "selected-model", [{ role: "user", content: "写正文" }], { retry: false })).rejects.toThrow(/empty/i);
});

it.each([true, false])("sends JSON constraints over the real transport and recovers length before returning actions (stream=%s)", async stream => {
  const contents = [JSON.stringify({ action: "create_post", args: { content: "partial" } }), JSON.stringify({ action: "create_post", args: { content: '他说"快跑"\n完整动作' } })];
  const bodies: Record<string, any>[] = [];
  vi.mocked(fetchWithProxy).mockImplementation(async (_url, init) => {
    // Model catalog background refresh is unrelated to the completion fixture.
    if (!init?.body) return new Response('{"data":[]}');
    const i = bodies.length;
    bodies.push(JSON.parse(init!.body as string));
    const choice = { [stream ? "delta" : "message"]: { content: contents[i] }, finish_reason: i === 0 ? "length" : "stop" };
    return new Response(stream ? `data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n` : JSON.stringify({ choices: [choice] }));
  });
  const g = await createStudioLlmGateway({ projectRoot: "/test", client: { ...client, stream }, config: { model: "selected-model" } as never });
  const result = await g.generateText({ messages: [{ role: "user", content: "Keep the story intact" }], tools, maxTokens: 1024 });
  expect(result.toolCalls).toEqual([{ toolName: "create_post", args: { content: '他说"快跑"\n完整动作' } }]);
  expect(bodies.map(x => [x.model, x.max_tokens, x.response_format])).toEqual([
    ["selected-model", 1024, { type: "json_object" }], ["selected-model", 2048, { type: "json_object" }],
  ]);
});

it("recovers an invalid action inside a real simulation and completes subsequent rounds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "simulation-recovery-"));
  let calls = 0;
  vi.mocked(fetchWithProxy).mockImplementation(async (_url, init) => {
    if (!init?.body) return new Response('{"data":[]}');
    const content = calls++ === 0
      ? '{"action":"create_post","args":{"content":"坏的"引号""}}'
      : JSON.stringify({ action: "create_post", args: { content: `第${calls}次完整行动，角色沿着侧门继续前进。` } });
    return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
  });
  try {
    const g = await createStudioLlmGateway({ projectRoot: "/test", client, config: { model: "selected-model" } as never });
    const rounds = vi.fn();
    const result = await new WonderwallService(g).runSimulation({
      simulationId: "json-recovery", simulationDir: dir,
      agentConfigs: [{ agent_id: 0, name: "小林", activity_level: 1, plot_participation: 95 }],
      simulationRequirement: "穿过侧门", platforms: ["twitter"], roundsPerPlatform: 2, onRoundActions: rounds,
    });
    expect(result.success).toBe(true);
    expect(rounds).toHaveBeenCalledTimes(2);
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(JSON.parse(readFileSync(join(dir, "run_state.json"), "utf8")).current_round).toBe(2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
