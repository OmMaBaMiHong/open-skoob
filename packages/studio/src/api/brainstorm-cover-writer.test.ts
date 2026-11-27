import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCoverBriefWriter } from "./brainstorm-cover.js";
import { loadProjectConfig, resolveUserModels, resolveUserApiKey, resolveUserServiceBaseUrl, createLLMClient, chatCompletion, resolveServicePreset } from "@skoob/core";
vi.mock("@skoob/core", () => ({
  loadProjectConfig: vi.fn(), resolveUserModels: vi.fn(), resolveUserApiKey: vi.fn(), resolveUserServiceBaseUrl: vi.fn(),
  createLLMClient: vi.fn(), chatCompletion: vi.fn(), resolveServicePreset: vi.fn(),
  generateImageFromPrompt: vi.fn(), inspectBrainstormCover: vi.fn(), composeBrainstormPoster: vi.fn(),
}));
describe("封面文字策划连接", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(loadProjectConfig).mockResolvedValue({ llm: { service: "default", model: "default-model", baseUrl: "https://unrelated.example", headers: { "X-Key": "unrelated" } } } as never);
    vi.mocked(resolveUserModels).mockResolvedValue({ serviceKey: "default", defaultModel: "default-model", services: [{ service: "custom", name: "chosen", baseUrl: "https://chosen.example/v1", apiFormat: "responses" }] } as never);
    vi.mocked(resolveUserApiKey).mockResolvedValue("chosen-key");
    vi.mocked(createLLMClient).mockReturnValue({} as never);
    vi.mocked(chatCompletion).mockResolvedValue({ content: "{}" } as never);
    vi.mocked(resolveServicePreset).mockReturnValue(undefined);
  });
  it("明确选择覆盖默认模型，使用该连接协议且不携带其他服务头", async () => {
    const writer = await createCoverBriefWriter("/project", { service: "custom:chosen", model: "exact-raw-id" });
    await writer.complete("system", "story");
    expect(writer.model).toBe("exact-raw-id");
    expect(createLLMClient).toHaveBeenCalledWith(expect.objectContaining({ service: "custom:chosen", model: "exact-raw-id", baseUrl: "https://chosen.example/v1", apiKey: "chosen-key", apiFormat: "responses" }));
    expect(vi.mocked(createLLMClient).mock.calls[0]![0]).not.toHaveProperty("headers");
    expect(chatCompletion).toHaveBeenCalledWith(expect.anything(), "exact-raw-id", expect.any(Array), expect.any(Object));
    expect(vi.mocked(chatCompletion).mock.lastCall![3]).not.toHaveProperty("maxTokens");
  });
  it("自定义地址缺失时不回落项目默认端点", async () => {
    vi.mocked(resolveUserServiceBaseUrl).mockResolvedValue(null);
    await expect(createCoverBriefWriter("/project", { service: "custom:missing", model: "exact-raw-id" })).rejects.toThrow("连接地址");
    expect(createLLMClient).not.toHaveBeenCalled();
  });
});
