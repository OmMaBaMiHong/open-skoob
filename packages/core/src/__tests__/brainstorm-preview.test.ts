import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { randomBytes } from "node:crypto";
import { prepareBrainstormPreview } from "../media/brainstorm-preview.js";

describe("homepage image budget", () => {
  it("compresses even noisy original images to WebP within 160 KiB, without enlarging", async () => {
    const original = await sharp(randomBytes(1536 * 2048 * 3), { raw: { width: 1536, height: 2048, channels: 3 } }).png().toBuffer();
    const preview = await prepareBrainstormPreview(original);
    const meta = await sharp(preview).metadata();
    expect(meta.format).toBe("webp");
    expect(meta.width).toBeLessThanOrEqual(640);
    expect(meta.height).toBeLessThanOrEqual(854);
    expect(preview.length).toBeLessThanOrEqual(160 * 1024);
    const small = await sharp({ create: { width: 120, height: 160, channels: 3, background: "red" } }).png().toBuffer();
    expect(await sharp(await prepareBrainstormPreview(small)).metadata()).toMatchObject({ width: 120, height: 160 });
  });
  it("rejects invalid image bytes instead of serving the original", async () => {
    await expect(prepareBrainstormPreview(Buffer.from("broken"))).rejects.toThrow();
  });
});
