import { describe, it, expect } from "vitest";
import { guessServiceFromBaseUrl, resolveServicePreset, listModelsForService } from "../llm/service-presets.js";

describe("service-presets regression", () => {
  describe("MiniMax preset", () => {
    it("has correct domestic MiniMax OpenAI-compatible baseUrl", () => {
      const preset = resolveServicePreset("minimax");
      expect(preset).toBeDefined();
      expect(preset!.baseUrl).toBe("https://api.minimaxi.com/v1");
    });

    it("uses openai-completions api format", () => {
      const preset = resolveServicePreset("minimax");
      expect(preset!.providerFamily).toBe("openai");
      expect(preset!.api).toBe("openai-completions");
    });

    it("has knownModels with current MiniMax chat models", () => {
      const preset = resolveServicePreset("minimax");
      expect(preset!.knownModels).toBeDefined();
      expect(preset!.knownModels).toHaveLength(8);
      expect(preset!.knownModels).toContain("MiniMax-M3");
      expect(preset!.knownModels).toContain("MiniMax-M2.7");
      expect(preset!.knownModels).toContain("MiniMax-M2.7-highspeed");
      expect(preset!.knownModels).toContain("MiniMax-M2.5");
      expect(preset!.knownModels).toContain("MiniMax-M2");
    });
  });

  describe("listModelsForService", () => {
    it("gaotk 聚合入口: preset 指向中转站,静态兜底为 openskoob 免费模型", async () => {
      const preset = resolveServicePreset("gaotk");
      expect(preset).toMatchObject({
        providerFamily: "openai",
        api: "openai-completions",
        baseUrl: "https://lai.gaotk.com/v1",
      });
      const models = await listModelsForService("gaotk");
      expect(models.map((m) => m.id)).toEqual(expect.arrayContaining([
        "openskoob-hy3-free",
        "openskoob-nemotron-3-ultra-free",
      ]));
      expect(guessServiceFromBaseUrl("https://lai.gaotk.com/v1")).toBe("gaotk");
    });

    it("returns provider bank models for minimax (B8 升级：provider.models 替代 preset.knownModels)", async () => {
      const models = await listModelsForService("minimax");
      expect(models.length).toBeGreaterThanOrEqual(7);
      expect(models.some((m) => m.id === "MiniMax-M3")).toBe(true);
      expect(models.some((m) => m.id === "MiniMax-M2.7")).toBe(true);
    });

    it("returns empty for custom service without apikey + baseUrl", async () => {
      const models = await listModelsForService("custom");
      expect(models).toEqual([]);
    });
  });
});
