import { beforeEach, expect, it, vi } from "vitest";
import { createLLMClient, resolveServiceModel, type ProjectConfig } from "@skoob/core";
import { resolveGeneralModel } from "./model-selection.js";
import { UNIFIED_CONTEXT_WINDOW_TOKENS } from "../../../../core/src/llm/model-defaults.js";

vi.mock("@skoob/core", async original => ({ ...await original<typeof import("@skoob/core")>(),
  resolveServiceModel: vi.fn(), createLLMClient: vi.fn(() => ({ selectedClient: true, _piModel: { contextWindow: 128_000 } })),
}));
const config = { llm: { service: "default-paid-service", model: "default-paid-model", apiKey: "fixture-default", baseUrl: "https://default.invalid" } } as ProjectConfig;
beforeEach(() => { vi.clearAllMocks(); });

it("pins the selected raw ID, credentials, endpoint and transport in the workflow client", async () => {
  vi.mocked(resolveServiceModel).mockResolvedValue({ model: { id: "chosen:free", baseUrl: "https://selected.invalid" } as never, apiKey: "fixture-selected" });
  await resolveGeneralModel("/fixture", config, { service: "custom:chosen", model: "chosen:free" }, { baseUrl: "https://selected.invalid", apiFormat: "responses", stream: false });
  expect(resolveServiceModel).toHaveBeenCalledExactlyOnceWith("custom:chosen", "chosen:free", "/fixture", "https://selected.invalid", "responses");
  expect(createLLMClient).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ service: "custom:chosen", model: "chosen:free", apiKey: "fixture-selected",
    baseUrl: "https://selected.invalid", apiFormat: "responses", stream: false }));
});

it("does not create a fallback client when the selected model cannot be resolved", async () => {
  vi.mocked(resolveServiceModel).mockRejectedValue(new Error("selected endpoint unavailable"));
  await expect(resolveGeneralModel("/fixture", config, { service: "custom:chosen", model: "chosen:free" })).rejects.toThrow("selected endpoint unavailable");
  expect(resolveServiceModel).toHaveBeenCalledTimes(1);
  expect(createLLMClient).not.toHaveBeenCalled();
});

it("uses the selected client's existing context budget for relay IDs absent from the SDK registry", async () => {
  const actual = await vi.importActual<typeof import("@skoob/core")>("@skoob/core");
  vi.mocked(createLLMClient).mockImplementationOnce(actual.createLLMClient);
  const model = { id: "deepseek-flash", baseUrl: "https://selected.invalid/v1", api: "openai-completions",
    contextWindow: 0, maxTokens: 16384, headers: { "User-Agent": "Skoob/1.3.5" } };
  vi.mocked(resolveServiceModel).mockResolvedValue({ model: model as never, apiKey: "fixture-selected" });
  const resolved = await resolveGeneralModel("/fixture", config, { service: "gaotk", model: model.id });
  expect(resolved.model).toEqual({ ...model, contextWindow: resolved.client._piModel!.contextWindow });
  expect(resolved.model.contextWindow).toBe(UNIFIED_CONTEXT_WINDOW_TOKENS); // Shared client policy, not a claimed provider capacity.
  expect(resolved.apiKey).toBe("fixture-selected");
  expect(model.contextWindow).toBe(0);
});

it("preserves a known selected model context window", async () => {
  vi.mocked(createLLMClient).mockReturnValueOnce({ _piModel: { contextWindow: 128_000 } } as never);
  vi.mocked(resolveServiceModel).mockResolvedValue({ model: { id: "small-model", contextWindow: 16000 } as never, apiKey: "fixture-selected" });
  const resolved = await resolveGeneralModel("/fixture", config, { service: "custom:chosen", model: "small-model" });
  expect(resolved.model.contextWindow).toBe(16000);
});

it("leaves the context guard active when neither selected model nor client supplies a budget", async () => {
  vi.mocked(createLLMClient).mockReturnValueOnce({} as never);
  vi.mocked(resolveServiceModel).mockResolvedValue({ model: { id: "unknown", contextWindow: 0 } as never, apiKey: "fixture-selected" });
  const resolved = await resolveGeneralModel("/fixture", config, { service: "custom:chosen", model: "unknown" });
  expect(resolved.model.contextWindow).toBe(0);
});

it.each([{ service: "chosen" }, { model: "chosen:free" }, {}])("refuses a missing persisted selection %j", async selection => {
  await expect(resolveGeneralModel("/fixture", config, selection)).rejects.toMatchObject({ code: "MODEL_SELECTION_MISSING" });
  expect(resolveServiceModel).not.toHaveBeenCalled();
  expect(createLLMClient).not.toHaveBeenCalled();
});
