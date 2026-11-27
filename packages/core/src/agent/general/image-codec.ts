import sharp from "sharp";
import { GeneralAgentError } from "../../db/general-agent-events.js";
import { GENERAL_ATTACHMENT_MAX_BYTES } from "./contracts.js";

const MAX_PIXELS = 64 * 1024 * 1024;
const MIME = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" } as const;
function decoder(bytes: Uint8Array) {
  if (!bytes.length || bytes.length > GENERAL_ATTACHMENT_MAX_BYTES) throw new GeneralAgentError("RESOURCE_LIMIT", "图片为空或超过 80 MiB 限制");
  return sharp(bytes, { failOn: "warning", limitInputPixels: MAX_PIXELS, animated: false });
}
async function metadata(bytes: Uint8Array) {
  const image = decoder(bytes); const info = await image.metadata();
  if (!info.format || !(info.format in MIME) || !info.width || !info.height || (info.pages ?? 1) > 1) throw new GeneralAgentError("UNSUPPORTED_IMAGE", "目前支持静态 PNG、JPEG、WebP 图片");
  return { image, width: info.width, height: info.height, mimeType: MIME[info.format as keyof typeof MIME] };
}

export async function inspectGeneralImage(bytes: Uint8Array) {
  try {
    const { image, ...info } = await metadata(bytes);
    await image.stats(); // Decode pixels, not just the header: truncated results are not successful images.
    return info;
  } catch (error) {
    if (error instanceof GeneralAgentError) throw error;
    throw new GeneralAgentError("INVALID_IMAGE", "图片无法完整解码或尺寸超过处理限制");
  }
}

export async function prepareGeneralImage(bytes: Uint8Array) {
  try {
    const { image, width, height } = await metadata(bytes);
    const prepared = await image.rotate().resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true }).webp({ quality: 90 }).toBuffer({ resolveWithObject: true });
    if (prepared.data.length > 8 * 1024 * 1024) throw new GeneralAgentError("RESOURCE_LIMIT", "图片传输副本仍超过 8 MiB，请缩小图片后重试");
    return { bytes: prepared.data, mimeType: "image/webp" as const,
      transformation: { originalWidth: width, originalHeight: height, width: prepared.info.width, height: prepared.info.height,
        byteLength: prepared.data.length, format: "webp", quality: 90, orientationApplied: true } };
  } catch (error) {
    if (error instanceof GeneralAgentError) throw error;
    throw new GeneralAgentError("INVALID_IMAGE", "图片无法完整解码或尺寸超过处理限制");
  }
}
