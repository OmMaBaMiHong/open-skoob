import { afterEach, expect, it, vi } from "vitest";
import * as llm from "../llm/provider.js";
import { BaseAgent } from "../agents/base.js";
import type { AgentContext } from "../agents/base.js";
import type { LLMMessage } from "../llm/provider.js";

const ZERO_USAGE = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

class SearchAgent extends BaseAgent {
  get name() { return "search-test"; }
  run(messages: ReadonlyArray<LLMMessage>) {
    return this.chatWithSearch(messages, { temperature: 0.3, maxTokens: 256 });
  }
}

afterEach(() => vi.restoreAllMocks());

it("uses the host research port and keeps the selected model for OpenAI clients", async () => {
  const client = { provider: "openai" } as AgentContext["client"];
  const controller = new AbortController();
  const webResearch = {
    search: vi.fn().mockResolvedValue({
      sources: [{ title: "Source", url: "https://example.test/source", snippet: "Evidence" }],
      receipt: { provider: "public", authMode: "keyless", requests: 1, usage: { searchRequests: 1 } },
    }),
    read: vi.fn().mockResolvedValue({ content: "Full source", requests: 1 }),
  };
  const context: AgentContext = { client, model: "selected-model", projectRoot: "/tmp", signal: controller.signal, webResearch };
  const completion = vi.spyOn(llm, "chatCompletion").mockResolvedValue({ content: "ok", usage: ZERO_USAGE } as never);

  await new SearchAgent(context).run([{ role: "user", content: "audit request" }]);

  expect(webResearch.search).toHaveBeenCalledWith("audit request", 3, controller.signal);
  expect(webResearch.read).toHaveBeenCalledWith("https://example.test/source", 4000, controller.signal);
  expect(completion).toHaveBeenCalledWith(client, "selected-model", [expect.objectContaining({
    role: "user",
    content: expect.stringContaining("Full source"),
  })], expect.objectContaining({ temperature: 0.3, maxTokens: 256, signal: controller.signal }));
  expect(completion.mock.calls[0]?.[3]).not.toHaveProperty("webSearch");
});

it("marks failed page-read request counts as unreported instead of adding zero", async () => {
  const webResearch = {
    search: vi.fn().mockResolvedValue({
      sources: [{ title: "Source", url: "https://example.test/source", snippet: "Evidence" }],
      receipt: { provider: "public", authMode: "keyless", requests: 2 },
    }),
    read: vi.fn().mockRejectedValue(new Error("page read failed")),
  };
  const completion = vi.spyOn(llm, "chatCompletion").mockResolvedValue({ content: "ok", usage: ZERO_USAGE } as never);
  const context: AgentContext = {
    client: { provider: "custom" } as AgentContext["client"], model: "selected-model", projectRoot: "/tmp", webResearch,
  };

  await new SearchAgent(context).run([{ role: "user", content: "audit request" }]);

  const prompt = completion.mock.calls[0]?.[2][0]?.content ?? "";
  expect(prompt).toContain("search HTTP requests: 2; page-read HTTP requests: not reported");
  expect(prompt).toContain("only the search snippets are available");
  expect(prompt).not.toContain("page-read HTTP requests: 0");
  expect(prompt).not.toContain("total HTTP requests:");
});

it("continues the audit with an explicit unavailable note when the host has no source", async () => {
  const completion = vi.spyOn(llm, "chatCompletion").mockResolvedValue({ content: "ok", usage: ZERO_USAGE } as never);
  const context: AgentContext = { client: { provider: "custom" } as AgentContext["client"], model: "selected-model", projectRoot: "/tmp" };

  await new SearchAgent(context).run([{ role: "user", content: "audit request" }]);

  expect(completion).toHaveBeenCalledOnce();
  expect(completion.mock.calls[0]?.[1]).toBe("selected-model");
  expect(completion.mock.calls[0]?.[2][0]?.content).toContain("no external sources were consulted");
  expect(completion.mock.calls[0]?.[3]).not.toHaveProperty("webSearch");
});

it("propagates cancellation from the shared search transport without calling the model", async () => {
  const controller = new AbortController();
  const webResearch = {
    search: vi.fn(async () => {
      controller.abort();
      throw new DOMException("The operation was aborted", "AbortError");
    }),
    read: vi.fn(),
  };
  const completion = vi.spyOn(llm, "chatCompletion");
  const context: AgentContext = {
    client: { provider: "custom" } as AgentContext["client"],
    model: "selected-model", projectRoot: "/tmp", signal: controller.signal, webResearch,
  };

  await expect(new SearchAgent(context).run([{ role: "user", content: "audit request" }]))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(completion).not.toHaveBeenCalled();
});
