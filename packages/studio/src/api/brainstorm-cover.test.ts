import { describe, expect, it, vi } from "vitest";
import { coverBriefMaterial, parseCoverBrief, generateCheckedCover, renderBrainstormCover, brainstormCoverSize } from "./brainstorm-cover.js";
import { generateImageFromPrompt, inspectBrainstormCover, composeBrainstormPoster } from "@skoob/core";
import { configuredCoverArtDirection, buildBrainstormImagePrompt } from "./brainstorm-cover.js";
import { defaultCoverConfig } from "./cover-strategies.js";

vi.mock("@skoob/core", async () => ({
  parseModelJson: (await vi.importActual<typeof import("@skoob/core")>("@skoob/core")).parseModelJson,
  generateImageFromPrompt: vi.fn(), inspectBrainstormCover: vi.fn(), composeBrainstormPoster: vi.fn(),
}));
const brief = {
  moment: "金殿当众揭破谎言", subject: "青灰官服的年轻译官", action: "抬起铜牌指向使臣",
  setting: "朱红殿柱和远处群臣", composition: "三分之二侧身，顶部留白", lighting: "冷天光配暖烛光", palette: "青灰与暗金配色",
};
describe("脑洞封面链路", () => {
  it("工笔与插画指令在策划和生图阶段均保留，不强制真人摄影", () => {
    const styles = defaultCoverConfig("owner").styles;
    for (const style of [styles[1]!, styles[5]!]) {
      style.typography.position = "bottom";
      expect(configuredCoverArtDirection(style)).toContain(style.artStyle);
      const prompt = buildBrainstormImagePrompt({ cardId: "a", title: "铜牌", genre: "历史" }, brief, style);
      expect(prompt).toContain(style.artStyle);
      expect(prompt).toContain("Bottom 25%");
      expect(prompt).not.toContain("photographic realism");
      expect(prompt).not.toContain("live-action");
    }
  });
  it("模型名前缀不影响实际支持的尺寸", () => {
    expect(brainstormCoverSize("openai/gpt-image-1.5")).toBe("1024x1536");
    expect(brainstormCoverSize("openai/dall-e-3")).toBe("1024x1792");
    expect(brainstormCoverSize("openai/gpt-image-2")).toBe("768x1024");
  });
  it("完整简介与尾部反转进入美术策划，材料作为JSON数据", () => {
    const synopsis = "故事铺垫".repeat(100) + "最终发现铜牌里藏着姐姐的声音";
    const material = JSON.parse(coverBriefMaterial({ cardId: "a", title: "铜牌", genre: "悬疑", synopsis }, undefined, "旧参考"));
    expect(material.synopsis).toBe(synopsis);
  });
  it("接受完整结构和JSON围栏，拒绝缺字段与空方案", () => {
    expect(parseCoverBrief("```json\n" + JSON.stringify(brief) + "\n```")).toEqual(brief);
    expect(() => parseCoverBrief('{"moment":"高清精美"}')).toThrow();
  });
  it("无效图最多重试一次，成功后停止", async () => {
    const generate = vi.fn().mockResolvedValueOnce("bad").mockResolvedValueOnce("good");
    const check = vi.fn().mockRejectedValueOnce(new Error("低清")).mockResolvedValueOnce(undefined);
    await expect(generateCheckedCover(generate, check)).resolves.toBe("good");
    expect(generate).toHaveBeenCalledTimes(2);
  });
  it("连续无效图和不确定网络结果不会无限重复计费", async () => {
    const bad = vi.fn().mockResolvedValue("bad");
    await expect(generateCheckedCover(bad, async () => { throw new Error("无效图片"); })).rejects.toThrow("无效图片");
    expect(bad).toHaveBeenCalledTimes(2);
    const network = vi.fn().mockRejectedValue(new Error("timeout"));
    await expect(generateCheckedCover(network, vi.fn())).rejects.toThrow("timeout");
    expect(network).toHaveBeenCalledTimes(1);
  });
  it("固定所选图片模型，传实际参数并独立排版完整书名", async () => {
    const request = { api: "images" as const, baseUrl: "https://images.example/v1", apiKey: "test", model: "agnes-image-2.5-flash" };
    const raw = { buffer: Buffer.from("raw"), extension: "png" as const };
    vi.mocked(generateImageFromPrompt).mockResolvedValue(raw);
    vi.mocked(inspectBrainstormCover).mockResolvedValue(undefined);
    vi.mocked(composeBrainstormPoster).mockResolvedValue(Buffer.from("poster"));
    const complete = vi.fn().mockResolvedValue(JSON.stringify(brief));
    const result = await renderBrainstormCover({ cardId: "a", title: "鸿胪寺：从九品译官，开局听懂万国谎言", genre: "历史", synopsis: "正文" }, { request, complete, quality: "参考" });
    expect(generateImageFromPrompt).toHaveBeenCalledWith(request, expect.stringContaining("抬起铜牌指向使臣"), "768x1024", expect.any(AbortSignal), { quality: "low", aspectRatio: "3:4", imageSize: "1K" });
    expect(composeBrainstormPoster).toHaveBeenCalledWith(raw.buffer, "鸿胪寺：从九品译官，开局听懂万国谎言");
    expect(result.poster.toString()).toBe("poster");
  });
});
