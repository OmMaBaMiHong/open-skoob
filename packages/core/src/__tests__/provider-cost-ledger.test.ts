import { afterEach, expect, it, vi } from "vitest";
import { chatCompletion, createLLMClient } from "../llm/provider.js";
import { LLMConfigSchema } from "../models/project.js";
import { withCostContext, setCostRecorder } from "../llm/cost-context.js";
vi.mock("../llm/model-admission.js", () => ({
  withModelAdmission: (
    _: unknown,
    signal: unknown,
    execute: (signal: unknown) => unknown,
  ) => execute(signal),
}));
afterEach(() => {
  setCostRecorder(undefined);
  vi.unstubAllGlobals();
});
it("records protocol fallback as two attempts, preserves explicit idempotency, and captures actual relay IDs", async () => {
  const start = vi.fn(async () => {}),
    finish = vi.fn(async () => {}),
    gateway = vi.fn(async () => {});
  setCostRecorder({ start, finish, gateway });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json(
        { error: { message: "400 unsupported response_format" } },
        { status: 400, headers: { "x-client-request-id": "rejected" } },
      ),
    )
    .mockResolvedValueOnce(
      Response.json(
        {
          choices: [{ message: { content: "{}" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
        },
        { headers: { "x-client-request-id": "accepted" } },
      ),
    );
  vi.stubGlobal("fetch", fetch);
  const client = createLLMClient(
    LLMConfigSchema.parse({
      provider: "openai",
      service: "custom",
      configSource: "studio",
      baseUrl: "https://ledger.invalid/v1",
      apiKey: "test-only",
      model: "deepseek-flash",
      stream: false,
      idempotencyHeader: "Idempotency-Key",
    }),
  );
  const result = await withCostContext(
    { runId: "r", stage: "extracting" },
    () =>
      chatCompletion(
        client,
        "deepseek-flash",
        [{ role: "user", content: "test" }],
        {
          responseFormat: { type: "json_object" },
          requestId: "stable-logical-key",
          retry: false,
        },
      ),
  );
  expect(result.content).toBe("{}");
  expect(start).toHaveBeenCalledTimes(2);
  expect(start.mock.calls[0][0].id).not.toBe(start.mock.calls[1][0].id);
  expect(start.mock.calls[0][0].logicalCallId).toBe(
    start.mock.calls[1][0].logicalCallId,
  );
  expect(finish.mock.calls.map(([, r]) => r.status)).toEqual([
    "failed",
    "succeeded",
  ]);
  expect(gateway.mock.calls.map(([, id]) => id)).toEqual([
    "client:rejected",
    "client:accepted",
  ]);
  expect(
    fetch.mock.calls.map(([, init]) =>
      new Headers(init.headers).get("Idempotency-Key"),
    ),
  ).toEqual(["stable-logical-key", "stable-logical-key"]);
});
