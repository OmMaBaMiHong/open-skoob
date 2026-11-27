import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { composeBrainstormPoster, inspectBrainstormCover } from "../media/brainstorm-poster.js";

const picture = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: "#344454" } }).png().toBuffer();
describe("脑洞海报产物", () => {
  it("sans 简体门与听渲染为不同真实字形，不能共用缺字方框", async () => {
    const raw = await picture(1536, 2048);
    const typography = { template: "modern", position: "top", font: "sans", color: "#ffffff" } as const;
    const glyphs = await Promise.all(["朱", "门", "听", "雪"].map(title => composeBrainstormPoster(raw, title, typography)));
    expect(glyphs[1]!.equals(glyphs[2]!)).toBe(false);
    expect(new Set(glyphs.map(buffer => buffer.toString("base64"))).size).toBe(4);
  });
  it("四种模板顶部与底部均在25%安全区排版，实际输出各不相同", async () => {
    const raw = await picture(1536, 2048);
    const outputs: Buffer[] = [];
    for (const template of ["classic", "modern", "suspense", "scifi"] as const) {
      for (const position of ["top", "bottom"] as const) {
        const output = await composeBrainstormPoster(raw, "鸿胪寺：从九品译官开局听懂万国谎言 Novel 2026", { template, position, font: "sans", color: "#ff0000" });
        outputs.push(output);
        const pixels = await sharp(output).removeAlpha().raw().toBuffer();
        let red = 0; let firstRow = 2048; let lastRow = 0;
        for (let i = 0; i < pixels.length; i += 3) {
          if (pixels[i]! > 180 && pixels[i + 1]! < 60 && pixels[i + 2]! < 60) {
            red++; const row = Math.floor(i / (1536 * 3));
            firstRow = Math.min(firstRow, row); lastRow = Math.max(lastRow, row);
          }
        }
        expect(red).toBeGreaterThan(100);
        if (position === "top") expect(lastRow).toBeLessThan(512);
        else expect(firstRow).toBeGreaterThanOrEqual(1536);
      }
    }
    expect(new Set(outputs.map(buffer => buffer.toString("base64"))).size).toBe(8);
  });
  it("底部排版保留顶部底图，颜色与模板改变真实像素", async () => {
    const raw = await picture(1536, 2048);
    const bottom = await composeBrainstormPoster(raw, "历史 Novel 2026", { template: "modern", font: "sans", color: "#ff0000", position: "bottom" });
    const top = await sharp(bottom).extract({ left: 768, top: 100, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    expect([...top]).toEqual([52, 68, 84]);
    const pixels = await sharp(bottom).extract({ left: 0, top: 1600, width: 1536, height: 448 }).removeAlpha().raw().toBuffer();
    let red = 0;
    for (let i = 0; i < pixels.length; i += 3) if (pixels[i]! > 180 && pixels[i + 1]! < 60 && pixels[i + 2]! < 60) red++;
    expect(red).toBeGreaterThan(100);
    const scifi = await composeBrainstormPoster(raw, "历史 Novel 2026", { template: "scifi", font: "sans", color: "#ff0000", position: "bottom" });
    expect(scifi.equals(bottom)).toBe(false);
  });
  it("拒绝损坏、低清和横图，接受真实竖版图片", async () => {
    await expect(inspectBrainstormCover(Buffer.from("html error page"))).rejects.toThrow();
    await expect(inspectBrainstormCover(await picture(256, 384))).rejects.toThrow("清晰度");
    await expect(inspectBrainstormCover(await picture(1536, 1024))).rejects.toThrow("比例");
    await expect(inspectBrainstormCover(await picture(1024, 1536))).resolves.toBeUndefined();
  });
  it("长中文书名可以完整排入竖版海报且底图中部保留", async () => {
    const raw = await picture(1024, 1536);
    const poster = await composeBrainstormPoster(raw, "鸿胪寺：从九品译官，开局听懂万国谎言");
    expect(await sharp(poster).metadata()).toMatchObject({ width: 1536, height: 2048, format: "png" });
    const center = await sharp(poster).extract({ left: 768, top: 1200, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    expect([...center]).toEqual([52, 68, 84]);
    await expect(composeBrainstormPoster(raw, " ")).rejects.toThrow("缺少书名");
  });
});
