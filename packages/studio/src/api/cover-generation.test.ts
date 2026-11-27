import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateConfiguredCover, validatePlatformCoverConnections, probePlatformCoverConnections } from "./cover-generation.js";
import { defaultCoverConfig } from "./cover-strategies.js";
import { generateImageFromPrompt, composeBrainstormPoster, resolveCoverGenerationRequest, resolveUserApiKey, resolveUserModels, resolveUserServiceBaseUrl, resolveServicePreset } from "@skoob/core";
import { createCoverBriefWriter } from "./brainstorm-cover.js";
import { runAsUser } from "./auth-context.js";
vi.mock("@skoob/core", async () => ({
  parseModelJson: (await vi.importActual<typeof import("@skoob/core")>("@skoob/core")).parseModelJson,
  generateImageFromPrompt: vi.fn(), inspectBrainstormCover: vi.fn(), composeBrainstormPoster: vi.fn(),
  resolveCoverGenerationRequest: vi.fn(), resolveCoverProviderPreset: vi.fn(),
  resolveServicePreset: vi.fn(), resolveUserApiKey: vi.fn(), resolveUserModels: vi.fn(), resolveUserServiceBaseUrl: vi.fn(),
}));
vi.mock("./auth-context.js", () => ({ runAsUser: vi.fn((_owner, run) => run()) }));
vi.mock("./brainstorm-cover.js", async importOriginal => ({ ...await importOriginal<typeof import("./brainstorm-cover.js")>(), createCoverBriefWriter: vi.fn() }));
const brief = { moment: "A hidden message revealed", subject: "A young court clerk", action: "Raises an old brass token", setting: "Ancient palace pillars", composition: "A single visual focus", lighting: "Soft window daylight", palette: "Red ink and pale paper" };
const complete = vi.fn();

describe("统一封面生成", () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveServicePreset).mockReturnValue(undefined);
    complete.mockResolvedValue(JSON.stringify(brief));
    vi.mocked(createCoverBriefWriter).mockResolvedValue({ model: "exact-text", complete });
    vi.mocked(generateImageFromPrompt).mockResolvedValue({ buffer: Buffer.from("raw"), extension: "png" });
    vi.mocked(composeBrainstormPoster).mockResolvedValue(Buffer.from("poster"));
    vi.mocked(resolveCoverGenerationRequest).mockResolvedValue({ api: "images", baseUrl: "https://user.example/v1", apiKey: "user-key", model: "user-image" });
  });
  it("用户生图沿用自己的路由；风格同时进入策划、图片请求与排版", async () => {
    const config = defaultCoverConfig("platform");
    config.styles[1]!.typography.position = "bottom";
    const stages: string[] = [];
    const result = await generateConfiguredCover("/project", { title: "铜牌", genre: "历史", synopsis: "完整故事", prompt: "更多留白" }, { config, onStage: async stage => { stages.push(stage); } });
    expect(resolveCoverGenerationRequest).toHaveBeenCalledWith({ root: "/project" });
    expect(runAsUser).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledWith(expect.stringContaining("古风工笔画"), expect.stringContaining("更多留白"));
    expect(generateImageFromPrompt).toHaveBeenCalledWith(expect.objectContaining({ model: "user-image" }), expect.stringContaining("古风工笔画"), expect.any(String), expect.any(AbortSignal), expect.any(Object));
    expect(composeBrainstormPoster).toHaveBeenCalledWith(Buffer.from("raw"), "铜牌", config.styles[1]!.typography);
    expect(result).toMatchObject({ imageModel: "user-image", textModel: "exact-text", raw: { contentType: "image/png" } });
    expect(stages).toEqual(["planning", "generating", "composing"]);
  });
  it("平台模型精确引用，使用明确服务身份且不调用用户默认图片路由", async () => {
    const config = defaultCoverConfig("service-owner");
    config.platformText = { service: "custom:text", model: "chosen-text" };
    config.platformImage = { service: "custom:images", model: "chosen-image" };
    vi.mocked(resolveUserApiKey).mockResolvedValue("platform-key");
    vi.mocked(resolveUserModels).mockResolvedValue({ services: [{ name: "images", baseUrl: "https://platform.example/v1" }] } as never);
    const result = await generateConfiguredCover("/project", { title: "铜牌", genre: "历史" }, { config, platform: true });
    expect(runAsUser).toHaveBeenCalledWith("service-owner", expect.any(Function));
    expect(createCoverBriefWriter).toHaveBeenCalledWith("/project", config.platformText);
    expect(resolveCoverGenerationRequest).not.toHaveBeenCalled();
    expect(generateImageFromPrompt).toHaveBeenCalledWith(expect.objectContaining({ model: "chosen-image", baseUrl: "https://platform.example/v1", apiKey: "platform-key" }), expect.any(String), expect.any(String), expect.any(AbortSignal), expect.any(Object));
    expect(result.imageModel).toBe("chosen-image");
    expect(generateImageFromPrompt).toHaveBeenCalledWith(expect.any(Object), expect.stringContaining("Simple readable composition"), "768x1024", expect.any(AbortSignal), { quality: "low", aspectRatio: "3:4", imageSize: "1K" });
  });
  it("平台连接不可用时在调用模型前失败，不借用其他路由", async () => {
    const config = defaultCoverConfig("service-owner");
    config.platformText = { service: "custom:text", model: "chosen-text" };
    config.platformImage = { service: "custom:missing", model: "chosen-image" };
    vi.mocked(resolveUserApiKey).mockResolvedValue("platform-key");
    vi.mocked(resolveUserModels).mockResolvedValue(null);
    vi.mocked(resolveUserServiceBaseUrl).mockResolvedValue(null);
    await expect(generateConfiguredCover("/project", { title: "铜牌", genre: "历史" }, { config, platform: true })).rejects.toThrow("连接地址");
    expect(resolveCoverGenerationRequest).not.toHaveBeenCalled();
    expect(generateImageFromPrompt).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });
  it("WebP 原图排版前持久化，排版失败仍保留恢复素材", async () => {
    vi.mocked(generateImageFromPrompt).mockResolvedValue({ buffer: Buffer.from("webp"), extension: "webp" } as never);
    vi.mocked(composeBrainstormPoster).mockRejectedValue(new Error("字体失败"));
    const saved = vi.fn();
    await expect(generateConfiguredCover("/project", { title: "铜牌", genre: "历史" }, { config: defaultCoverConfig("owner"), onRaw: saved })).rejects.toThrow("字体失败");
    expect(saved).toHaveBeenCalledWith({ buffer: Buffer.from("webp"), extension: "webp", contentType: "image/webp" }, expect.objectContaining({ imageModel: "user-image", style: expect.objectContaining({ id: "history-ark" }) }));
    expect(saved.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(composeBrainstormPoster).mock.invocationCallOrder[0]!);
  });

  it("连接预检只解析配置，不发网络或付费请求，不返回密钥", async () => {
    const config = platformConfig();
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    const result = await validatePlatformCoverConnections("/project", config);
    expect(result.image.probeStatus).toBe("not_probed");
    expect(result.text.probeStatus).toBe("not_probed");
    expect(JSON.stringify(result)).not.toContain("platform-key");
    expect(fetcher).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(generateImageFromPrompt).not.toHaveBeenCalled();
  });
  it("探活只读取模型目录，明确目录未列出模型以及生成能力未验证", async () => {
    const config = platformConfig();
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: "chosen-image" }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: "other-text" }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetcher);
    const result = await probePlatformCoverConnections("/project", config);
    expect(result.image).toMatchObject({ probeStatus: "connected", modelListed: true });
    expect(result.text).toMatchObject({ probeStatus: "connected", modelListed: false });
    expect(result.message).toContain("不证明实际出图");
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [url, options] of fetcher.mock.calls) {
      expect(url).toMatch(/\/models$/);
      expect(options).toMatchObject({ method: "GET", redirect: "error" });
    }
    expect(complete).not.toHaveBeenCalled();
    expect(generateImageFromPrompt).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("platform-key");
  });
  it("models 不支持或鉴权失败不显示连接成功", async () => {
    const config = platformConfig();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("unsupported", { status: 404 })).mockResolvedValueOnce(new Response("denied", { status: 401 })));
    const result = await probePlatformCoverConnections("/project", config);
    expect(result.image.probeStatus).toBe("unsupported");
    expect(result.text.probeStatus).toBe("failed");
  });

});

function platformConfig() {
  const config = defaultCoverConfig("service-owner");
  config.platformText = { service: "custom:text", model: "chosen-text" };
  config.platformImage = { service: "custom:images", model: "chosen-image" };
  vi.mocked(resolveUserApiKey).mockResolvedValue("platform-key");
  vi.mocked(resolveUserModels).mockResolvedValue({ services: [{ name: "images", baseUrl: "https://images.example/v1" }, { name: "text", baseUrl: "https://text.example/v1" }] } as never);
  return config;
}
