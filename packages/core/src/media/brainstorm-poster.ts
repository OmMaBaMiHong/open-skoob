import sharp from "sharp";
import { createCanvas, loadImage } from "@napi-rs/canvas";

/** 真实解码及规格检查；不声称能自动判断人物美观或剧情准确性。 */
export async function inspectBrainstormCover(bytes: Uint8Array): Promise<void> {
  const image = sharp(bytes, { failOn: "warning", limitInputPixels: 32 * 1024 * 1024 });
  const meta = await image.metadata();
  if (!meta.width || !meta.height || Math.min(meta.width, meta.height) < 768) {
    throw new Error("封面清晰度不足：短边至少需要768像素");
  }
  if (meta.width / meta.height < 0.5 || meta.width / meta.height > 0.85 || (meta.pages ?? 1) > 1) {
    throw new Error("封面比例不符合竖版要求");
  }
  await image.stats();
}

export interface CoverTypography {
  template: "classic" | "modern" | "suspense" | "scifi";
  font: "serif" | "sans";
  color: string;
  position: "top" | "bottom";
}

/** 底图保留全部内容；标题独立排版，避免模型生成错字。 */
export async function composeBrainstormPoster(bytes: Uint8Array, title: string, typography: CoverTypography = { template: "classic", font: "serif", color: "#f7e7bd", position: "top" }): Promise<Buffer> {
  await inspectBrainstormCover(bytes);
  const width = 1536; const height = 2048;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  const normalized = await sharp(bytes).rotate().png().toBuffer();
  const source = await loadImage(normalized);
  const backdrop = await sharp(normalized).resize(width, height, { fit: "cover" }).blur(24).png().toBuffer();
  ctx.drawImage(await loadImage(backdrop), 0, 0, width, height);
  const scale = Math.min(width / source.width, height / source.height);
  ctx.drawImage(source, (width - source.width * scale) / 2, (height - source.height * scale) / 2, source.width * scale, source.height * scale);
  if (!/^#[0-9a-f]{6}$/iu.test(typography.color)) throw new Error("书名颜色必须为六位十六进制色值");
  const bottom = typography.position === "bottom";
  const shade = ctx.createLinearGradient(0, bottom ? height : 0, 0, bottom ? height * 0.64 : height * 0.36);
  shade.addColorStop(0, "rgba(8,12,20,0.82)"); shade.addColorStop(1, "rgba(8,12,20,0)");
  ctx.fillStyle = shade; ctx.fillRect(0, bottom ? height * 0.64 : 0, width, height * 0.36);
  const text = title.replace(/[\r\n\t]+/gu, " ").trim();
  if (!text) throw new Error("封面缺少书名");
  const maxWidth = width * 0.84;
  // Include the outer margin and scifi accent inside the reserved 25% area.
  const titleBoxHeight = height * 0.185;
  const templates = { classic: { fontSize: 114, lineHeight: 1.23, align: "center" }, modern: { fontSize: 108, lineHeight: 1.18, align: "left" }, suspense: { fontSize: 122, lineHeight: 1.08, align: "center" }, scifi: { fontSize: 104, lineHeight: 1.2, align: "left" } } as const;
  const layout = templates[typography.template];
  // Canvas may not expose macOS PingFang; keep installed GB/Unicode families
  // before generic sans-serif, whose CJK fallback can lack simplified glyphs.
  const family = typography.font === "serif" ? '"Noto Serif CJK SC", "Songti SC", "SimSun", serif' : '"Noto Sans CJK SC", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", "Hiragino Sans GB", "Arial Unicode MS", sans-serif';
  let fontSize: number = layout.fontSize; let lines: string[] = [];
  // 逐字测量，兼容中英混排；长书名缩字号而不截断。
  while (fontSize >= 24) {
    ctx.font = `bold ${fontSize}px ${family}`;
    lines = []; let line = "";
    for (const char of text) {
      if (line && ctx.measureText(line + char).width > maxWidth) { lines.push(line); line = char; }
      else line += char;
    }
    if (line) lines.push(line);
    if (lines.length * fontSize * layout.lineHeight <= titleBoxHeight) break;
    fontSize -= 4;
  }
  if (lines.length * fontSize * layout.lineHeight > titleBoxHeight) throw new Error("书名过长，无法在封面安全区完整排版");
  ctx.textAlign = layout.align; ctx.textBaseline = "top";
  ctx.fillStyle = typography.color;
  ctx.shadowColor = "rgba(0,0,0,0.8)"; ctx.shadowBlur = 12; ctx.shadowOffsetY = 3;
  const x = layout.align === "left" ? width * 0.08 : width / 2;
  const y = bottom ? height * 0.945 - lines.length * fontSize * layout.lineHeight : height * 0.055;
  lines.forEach((line, index) => ctx.fillText(line, x, y + index * fontSize * layout.lineHeight));
  if (typography.template === "scifi") {
    ctx.shadowBlur = 0;
    ctx.fillRect(width * 0.08, bottom ? y - 20 : y + lines.length * fontSize * layout.lineHeight + 10, width * 0.16, 4);
  }
  return canvas.toBuffer("image/png");
}
