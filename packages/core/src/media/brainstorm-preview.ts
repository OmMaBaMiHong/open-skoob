import sharp from "sharp";

/** Homepage previews have a byte budget independent of the image provider. */
export async function prepareBrainstormPreview(bytes: Uint8Array): Promise<Buffer> {
  for (const [width, height, quality] of [[640, 854, 68], [480, 640, 52], [320, 428, 40]]) {
    const output = await sharp(bytes, { limitInputPixels: 32 * 1024 * 1024 }).rotate()
      .resize({ width, height, fit: "inside", withoutEnlargement: true }).webp({ quality, effort: 4 }).toBuffer();
    if (output.length <= 160 * 1024) return output;
  }
  throw new Error("脑洞预览图超过体积上限");
}
