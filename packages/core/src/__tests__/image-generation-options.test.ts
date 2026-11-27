import { afterEach, describe, expect, it, vi } from "vitest";
import { generateImageFromPrompt, resolveCoverGenerationRequest, type ShortFictionCoverRequest } from "../pipeline/short-fiction-runner.js";
import { setCredentialResolver } from "../llm/credential-port.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setCredentialResolver(null);
});

function mockGeneration(api: ShortFictionCoverRequest["api"]) {
  const payload = api === "gemini"
    ? { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "ZmFrZQ==" } }] } }] }
    : api === "responses"
      ? { output: [{ type: "image_generation_call", result: "ZmFrZQ==" }] }
      : { data: [{ b64_json: "ZmFrZQ==" }] };
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(payload)));
  vi.stubGlobal("fetch", fetchMock);
  return () => JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
}

function request(api: ShortFictionCoverRequest["api"], model: string): ShortFictionCoverRequest {
  return { api, model, baseUrl: "https://images.example.test/v1", apiKey: "test-key" };
}

const options = { quality: "high", aspectRatio: "3:4", imageSize: "2K" } as const;

describe("image generation output options", () => {
  it.each(["gpt-image-1.5", "dall-e-3"])("uses the economy quality for %s", async model => {
    const body = mockGeneration("images");
    await generateImageFromPrompt(request("images", model), "simple scene", "1024x1536", undefined, { quality: "low", imageSize: "1K", aspectRatio: "3:4" });
    expect(body().quality).toBe(model === "dall-e-3" ? "standard" : "low");
  });
  it("sends the 1K tier to Agnes for small preview generation", async () => {
    const body = mockGeneration("images");
    await generateImageFromPrompt(request("images", "agnes-image-2.5-flash"), "simple scene", "768x1024", undefined, { quality: "low", imageSize: "1K", aspectRatio: "3:4" });
    expect(body()).toMatchObject({ size: "1K", ratio: "3:4" });
  });
  it("resolves a selected image service endpoint saved with user credentials", async () => {
    vi.stubEnv("SKOOB_COVER_ENDPOINT", "");
    vi.stubEnv("SKOOB_COVER_BASE_URL", "");
    const baseUrl = vi.fn(async () => " https://images.example.test/v1 ");
    setCredentialResolver({
      hasIdentity: () => true,
      apiKey: async (service) => service === "custom:My images" ? "my-image-key" : null,
      baseUrl,
      models: async () => ({
        serviceKey: null, defaultModel: null, bulkModel: null, services: [],
        overrides: { image: { service: "custom:My images", model: "agnes-image-2.1-flash" } },
      }),
    });
    const resolved = await resolveCoverGenerationRequest({ root: "/unused-cover-test-root" });
    expect(baseUrl).toHaveBeenCalledWith("custom:My images");
    expect(resolved).toEqual({
      api: "images", baseUrl: "https://images.example.test/v1",
      endpoint: "https://images.example.test/v1/images/generations",
      model: "agnes-image-2.1-flash", apiKey: "my-image-key",
    });
  });

  it.each(["images", "responses", "gemini"] as const)("preserves the existing %s request without options", async (api) => {
    const body = mockGeneration(api);
    const result = await generateImageFromPrompt(request(api, "existing-model"), "cover scene", "1024x1360");
    expect(result.buffer.toString()).toBe("fake");
    expect(body()).toEqual(api === "gemini"
      ? { contents: [{ role: "user", parts: [{ text: "cover scene" }] }], generationConfig: { responseModalities: ["IMAGE", "TEXT"] } }
      : api === "responses"
        ? { model: "existing-model", input: "cover scene", tools: [{ type: "image_generation", size: "1024x1360" }] }
        : { model: "existing-model", prompt: "cover scene", n: 1, size: "1024x1360" });
  });

  it.each(["gpt-image-1", "gpt-image-1.5", "gpt-image-2", "openai/gpt-image-2.5-sunburst"])("requests high quality for %s without changing the selected model or size", async (model) => {
    const body = mockGeneration("images");
    await generateImageFromPrompt(request("images", model), "cover scene", "1024x1536", undefined, options);
    expect(body()).toEqual({ model, prompt: "cover scene", n: 1, size: "1024x1536", quality: "high" });
  });

  it("maps high quality to the supported DALL-E 3 hd setting", async () => {
    const body = mockGeneration("images");
    await generateImageFromPrompt(request("images", "dall-e-3"), "cover scene", "1024x1792", undefined, options);
    expect(body().quality).toBe("hd");
  });

  it.each(["custom-image-model", "dall-e-2", "gemini-3-pro-image"])("does not send unsupported OpenAI quality options to %s", async (model) => {
    const body = mockGeneration("images");
    await generateImageFromPrompt(request("images", model), "cover scene", "1024x1360", undefined, options);
    expect(body()).toEqual({ model, prompt: "cover scene", n: 1, size: "1024x1360" });
  });

  it("sets quality inside the Responses image tool", async () => {
    const body = mockGeneration("responses");
    await generateImageFromPrompt(request("responses", "gpt-5"), "cover scene", "1024x1536", undefined, options);
    expect(body().tools).toEqual([{ type: "image_generation", size: "1024x1536", quality: "high" }]);
    expect(body()).not.toHaveProperty("quality");
  });

  it.each([
    ["agnes-image-2.1-flash", "1024x1360"],
    ["agnes-image-2.5-flash", "1536x2048"],
  ])("uses %s resolution tiers and ratio instead of %s", async (model, size) => {
    const body = mockGeneration("images");
    await generateImageFromPrompt(request("images", model), "cover scene", size, undefined, options);
    expect(body()).toEqual({ model, prompt: "cover scene", n: 1, size: "2K", ratio: "3:4" });
  });

  it("passes the reference image to the images API as a data URL", async () => {
    const body = mockGeneration("images");
    await generateImageFromPrompt(request("images", "agnes-image-2.5-flash"), "换皮封面", "768x1024", undefined, {
      imageSize: "1K", aspectRatio: "3:4",
      referenceImage: { data: new Uint8Array([0x89, 0x50]), contentType: "image/png" },
    });
    expect(body().image).toBe("data:image/png;base64,iVA=");
  });

  it.each(["responses", "gemini"] as const)("ignores the reference image on %s", async (api) => {
    const body = mockGeneration(api);
    await generateImageFromPrompt(request(api, "agnes-image-2.5-flash"), "cover scene", "768x1024", undefined, {
      referenceImage: { data: new Uint8Array([0x89, 0x50]), contentType: "image/png" },
    });
    expect(JSON.stringify(body())).not.toContain("data:image/png");
  });

  it("preserves legacy Agnes size requests when options are not provided", async () => {
    const body = mockGeneration("images");
    await generateImageFromPrompt(request("images", "agnes-image-2.1-flash"), "cover scene", "1024x1360");
    expect(body()).toEqual({ model: "agnes-image-2.1-flash", prompt: "cover scene", n: 1, size: "1024x1360" });
  });

  it.each(["gemini-3-pro-image", "gemini-3-pro-image-preview", "gemini-3.1-flash-image"])("passes native ratio and resolution to %s", async (model) => {
    const body = mockGeneration("gemini");
    await generateImageFromPrompt(request("gemini", model), "cover scene", "1024x1360", undefined, options);
    expect(body().generationConfig).toEqual({ responseModalities: ["IMAGE", "TEXT"], imageConfig: { aspectRatio: "3:4", imageSize: "2K" } });
  });

  it("does not ask Gemini 2.5 for unsupported 2K output", async () => {
    const body = mockGeneration("gemini");
    await generateImageFromPrompt(request("gemini", "gemini-2.5-flash-image"), "cover scene", "1024x1360", undefined, options);
    expect(body().generationConfig.imageConfig).toEqual({ aspectRatio: "3:4" });
  });

  it("does not invent image configuration support for an unknown Gemini model", async () => {
    const body = mockGeneration("gemini");
    await generateImageFromPrompt(request("gemini", "custom-model"), "cover scene", "1024x1360", undefined, options);
    expect(body().generationConfig).toEqual({ responseModalities: ["IMAGE", "TEXT"] });
  });
});
