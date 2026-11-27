import { isStandardChapterHeading } from "../../utils/chapter-recognizer.js";
import { extname } from "node:path";
import { extractRawText } from "mammoth";
import JSZip from "jszip";
import { getDocumentProxy } from "unpdf";
import { GENERAL_ATTACHMENT_MAX_BYTES } from "./contracts.js";
import { TEXT_ENCODINGS, detectTextEncoding, normalizeDecodedText, type TextEncoding } from "../../utils/text-encoding.js";

export type DocumentErrorCode = "EMPTY_FILE" | "UNSUPPORTED_TYPE" | "PARSE_FAILED" | "RESOURCE_LIMIT" | "ENCODING_UNCERTAIN";
export class DocumentError extends Error {
  constructor(readonly code: DocumentErrorCode, message: string) { super(message); }
}
export interface DocumentSegment {
  start: number; end: number; page?: number; chapterId?: string; title?: string;
}
export interface ParsedDocument {
  kind: "text" | "image"; mimeType: string; text: string; segments: DocumentSegment[];
  encoding?: string; ocrPages: number[];
}
// 字数上限与上传上限同源：原文按 UTF-8 中文最坏每字 3 字节换算，上传放行多少解析就吃下多少，
// 两头不许各定各的（此前独立 8M 字 ≈ 24MB，与 80MiB 上传上限打架，超宽的书"传得上、析不动"）。
export const MAX_TEXT_CHARS = Math.floor(GENERAL_ATTACHMENT_MAX_BYTES / 3);
const SEGMENT_CHARS = 12_000;
const TEXT_EXTENSIONS = new Set([".txt", ".md", ".markdown", ".csv", ".json", ".jsonl", ".yaml", ".yml", ".xml",
  ".html", ".css", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".py", ".sh", ".sql", ".rs", ".go", ".java", ".c", ".cpp", ".h", ".log"]);

const DECODED_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000e-\u001f]/u;
const JUNK_CLEAN_PATTERN = /\uFFFD|[\u0000-\u0008\u000b\u000e-\u001f]/gu;
// 站点注水容错（2026-10-27 吞噬星空事故）：抓取站 txt 常在头/尾塞少量二进制
// 垃圾字节防盗扒，正文是干净文本。垃圾有界：最多 4KB 且不超过全文 0.5%，
// 超界视为真二进制文件照旧拒收。
const JUNK_BOUND_BYTES = 4096;
const JUNK_RATIO = 0.005;
// 切点先用 64KB 探针验证再全文解码一次（生产事故复盘：按阶梯对 16MB 全文反复
// 严格解码，在并发拆书的 1GB 堆高压下分配失败被吞成「编码不对」，同文件时过
// 时败——探针把全文解码次数从约 90 次降到 1 次，压力敏感随之消失）。
const JUNK_PROBE_BYTES = 65536;
const JUNK_CUT_STEPS: readonly number[] = (() => {
  const steps: number[] = [];
  for (let i = 1; i <= 32; i++) steps.push(i);
  steps.push(48, 64, 96, 128, 192, 256, 384, 512, 768, 1024, 1536, 2048, 3072, 4096);
  return steps;
})();

function decodeStrictText(encoding: string, bytes: Uint8Array): string | null {
  try {
    const text = normalizeDecodedText(new TextDecoder(encoding, { fatal: true }).decode(bytes));
    return DECODED_CONTROL_CHARS.test(text) ? null : text;
  } catch (error) {
    // TextDecoder 对非法字节抛 TypeError（=编码不匹配，容错继续）；内存不足等
    // 系统性错误（RangeError 等）如实上抛，绝不伪装成编码失败。
    if (error instanceof TypeError) return null;
    throw error;
  }
}

function decodeWithJunkTolerance(bytes: Uint8Array): { text: string; encoding: string } | null {
  const bound = Math.min(JUNK_BOUND_BYTES, Math.floor(bytes.length * JUNK_RATIO));
  if (bound >= 1) {
    for (const encoding of ["utf-8", "gb18030"] as const) {
      for (const cut of JUNK_CUT_STEPS) {
        if (cut > bound) break;
        const headProbe = bytes.subarray(cut, Math.min(cut + JUNK_PROBE_BYTES, bytes.length));
        if (decodeStrictText(encoding, headProbe) !== null) {
          const head = decodeStrictText(encoding, bytes.subarray(cut));
          if (head !== null) return { text: head, encoding };
        }
        const tailProbe = bytes.subarray(Math.max(0, bytes.length - cut - JUNK_PROBE_BYTES), bytes.length - cut);
        if (tailProbe.length > 0 && decodeStrictText(encoding, tailProbe) !== null) {
          const tail = decodeStrictText(encoding, bytes.subarray(0, bytes.length - cut));
          if (tail !== null) return { text: tail, encoding };
        }
      }
    }
  }
  // 周期性注水（真实样本：仙逆.txt 每 ~24KB 塞一段垃圾，总量占 0.13%）：头尾
  // 剥离救不了，改用非严格解码，按坏字符（替换符+控制符）密度判定，密度足够低
  // 就清洗后接受。只有出现替换符（非法字节=真注水）才启用；纯控制符的编码歧义
  // 文件（如无 BOM 的 UTF-16 被当 UTF-8 读出 NUL）仍走显式选码失败路径。多编码
  // 都试一遍取坏字符最少的，避免 ASCII 重的内容被错误编码的低替换率骗过。
  // 计数与清洗都不物化巨型数组（charCodeAt 逐位扫 + replace 原位清洗）。
  let best: { text: string; encoding: string } | null = null;
  let bestBad = Number.POSITIVE_INFINITY;
  for (const encoding of ["utf-8", "gb18030"] as const) {
    const text = new TextDecoder(encoding, { fatal: false }).decode(bytes);
    let fffd = 0, bad = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 0xFFFD) { fffd++; bad++; }
      else if (code < 0x20 && (code <= 0x08 || code === 0x0b || (code >= 0x0e && code <= 0x1f))) bad++;
    }
    if (fffd === 0) continue;
    if (bad < bestBad) {
      bestBad = bad;
      best = { encoding, text: text.replace(JUNK_CLEAN_PATTERN, "") };
    }
  }
  if (best && bestBad <= Math.floor(best.text.length * JUNK_RATIO)) return best;
  return null;
}

export function decodeDocumentText(bytes: Uint8Array, requestedEncoding?: string): { text: string; encoding: string } {
  if (requestedEncoding && !TEXT_ENCODINGS.includes(requestedEncoding as TextEncoding)) {
    throw new DocumentError("ENCODING_UNCERTAIN", "请选择 UTF-8、UTF-16LE、UTF-16BE 或 GB18030 编码");
  }
  /*
   * 无显式指定时：BOM 认 UTF-16，其余走统一探测（严格 UTF-8 → 严格
   * GB18030）。GBK 存量 txt 在这里直接解析成功，而不是抛
   * 「无法可靠识别文字编码」让用户走进重试死胡同。
   * 直读失败（编码探测不出 / 解码炸 / 解出控制字节）再走注水容错：按阶梯
   * 剥头尾垃圾重试，垃圾占比极小且剥后干净才接受。
   */
  const bomEncoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : null;
  const encoding = requestedEncoding ?? bomEncoding ?? detectTextEncoding(bytes);
  let decodedFailure: "undetected" | "undecodable" | "binary" = "undetected";
  if (encoding) {
    const text = decodeStrictText(encoding, bytes);
    if (text !== null) return { text, encoding };
    try { new TextDecoder(encoding, { fatal: true }).decode(bytes); decodedFailure = "binary"; }
    catch { decodedFailure = "undecodable"; }
  }
  // 注水容错只救自动探测（未知来源的站群注水文件）；显式指定编码或 BOM 是用户
  // /格式的明确信号，读不通就失败走选码重试，绝不静默改判——否则 UTF-8 文件会被
  // 错选的 UTF-16 误读成乱码还被当成功（2026-10-27 真实回归）。
  const salvageable = !requestedEncoding && !bomEncoding;
  if (salvageable && encoding && decodedFailure === "binary") {
    // 探测出的编码能严格解码、只是正文混入少量合法编码的控制字符（真实样本：
    // 吞噬星空全书 551 万字、严格 UTF-8、仅 9 个游离 0x1E，密度 0.0002%）。密度
    // 在界内直接清洗；无 BOM UTF-16 被读成 UTF-8 的歧义文件 NUL 密度 ~50%，照样
    // 被密度闸挡下走选码重试。
    const strict = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    const bad = (strict.match(JUNK_CLEAN_PATTERN) ?? []).length;
    if (bad > 0 && bad <= Math.floor(strict.length * JUNK_RATIO)) {
      return { text: normalizeDecodedText(strict.replace(JUNK_CLEAN_PATTERN, "")), encoding };
    }
  }
  const salvaged = salvageable ? decodeWithJunkTolerance(bytes) : null;
  if (salvaged) return salvaged;
  if (salvageable) {
    // 失败必须留下可观测证据（2026-10-27 复盘：失败全靠 DB 消息反推，现场零痕迹）。
    console.warn("[document-parser] junk salvage failed", JSON.stringify({
      bytes: bytes.length, detected: encoding, failure: decodedFailure,
      head: Array.from(bytes.subarray(0, 16)).map(b => b.toString(16).padStart(2, "0")).join(""),
    }));
  }
  if (decodedFailure === "binary") {
    throw new DocumentError("ENCODING_UNCERTAIN", "文件包含非文本字节或编码不正确，请检查文件类型和编码");
  }
  throw new DocumentError("ENCODING_UNCERTAIN", "无法可靠识别文字编码，请选择原文件编码后重试");
}

export function segmentDocument(text: string, page?: number, baseOffset = 0): DocumentSegment[] {
  const chars = Array.from(text);
  const boundaries: { start: number; title: string }[] = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    if (isStandardChapterHeading(line) || /^\s*#{1,3}\s+\S/u.test(line)) {
      boundaries.push({ start: offset, title: line.trim().slice(0, 200) });
    }
    offset += Array.from(line).length + 1;
  }
  if (boundaries[0]?.start !== 0) boundaries.unshift({ start: 0, title: "正文" });
  const segments: DocumentSegment[] = [];
  for (let i = 0; i < boundaries.length; i++) {
    const boundary = boundaries[i]!;
    const end = boundaries[i + 1]?.start ?? chars.length;
    for (let at = boundary.start; at < end; at += SEGMENT_CHARS) {
      segments.push({ start: baseOffset + at, end: baseOffset + Math.min(at + SEGMENT_CHARS, end),
        chapterId: page ? `page-${page}-chapter-${i + 1}` : `chapter-${i + 1}`, title: boundary.title, ...(page ? { page } : {}) });
    }
  }
  return segments;
}

function assertText(text: string, allowEmpty = false): void {
  if (!allowEmpty && !text.trim()) throw new DocumentError("EMPTY_FILE", "文件中没有可读取的文字");
  if (text.length > MAX_TEXT_CHARS * 2 || Array.from(text).length > MAX_TEXT_CHARS) throw new DocumentError("RESOURCE_LIMIT", "文字总量超过单份材料处理上限");
}

function imageType(bytes: Buffer): string | undefined {
  if (bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && bytes.toString("ascii", 12, 16) === "IHDR") {
    if (!bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)) throw new DocumentError("PARSE_FAILED", "PNG 图片尺寸无效");
    return "image/png";
  }
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 13 && /^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.length >= 30 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return undefined;
}

export async function parseDocument(input: { filename: string; bytes: Uint8Array; encoding?: string }): Promise<ParsedDocument> {
  const bytes = Buffer.from(input.bytes);
  if (!bytes.length) throw new DocumentError("EMPTY_FILE", "文件为空，请选择有内容的文件");
  if (bytes.length > GENERAL_ATTACHMENT_MAX_BYTES) throw new DocumentError("RESOURCE_LIMIT", "文件超过上传大小限制");
  const mimeType = imageType(bytes);
  if (mimeType) return { kind: "image", mimeType, text: "", segments: [], ocrPages: [] };
  try {
    if (bytes.toString("ascii", 0, 5) === "%PDF-") {
      const pdf = await getDocumentProxy(new Uint8Array(bytes));
      try {
        if (pdf.numPages > 2000) throw new DocumentError("RESOURCE_LIMIT", "PDF 超过 2000 页处理上限");
        const segments: DocumentSegment[] = [];
        const ocrPages: number[] = [];
        const texts: string[] = [];
        let offset = 0;
        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
          const page = await pdf.getPage(pageNumber);
          try {
            const content = await page.getTextContent();
            const text = content.items.map((item: unknown) => {
              if (!item || typeof item !== "object" || !("str" in item) || typeof item.str !== "string") return "";
              return item.str + ("hasEOL" in item && item.hasEOL ? "\n" : " ");
            }).join("").trimEnd() + "\n";
            if (!text.trim()) ocrPages.push(pageNumber);
            texts.push(text);
            segments.push(...segmentDocument(text, pageNumber, offset));
            offset += Array.from(text).length;
            if (offset > MAX_TEXT_CHARS) throw new DocumentError("RESOURCE_LIMIT", "PDF 文字总量超过处理上限");
          } finally { page.cleanup(); }
        }
        return { kind: "text", mimeType: "application/pdf", text: texts.join(""), segments, ocrPages };
      } finally { await pdf.destroy(); }
    }
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
      if (extname(input.filename).toLowerCase() !== ".docx") throw new DocumentError("UNSUPPORTED_TYPE", "暂不支持此压缩文件类型");
      const zip = await JSZip.loadAsync(bytes);
      if (!zip.file("word/document.xml") || !zip.file("[Content_Types].xml")) throw new DocumentError("PARSE_FAILED", "文件不是有效的 DOCX 文档");
      // Mammoth inflates ZIP entries. Check the archive's declared expansion before extraction.
      const entries = Object.values(zip.files);
      const expanded = entries.reduce((sum, entry) => sum + Number((entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0), 0);
      if (entries.length > 5000 || expanded > GENERAL_ATTACHMENT_MAX_BYTES * 2) throw new DocumentError("RESOURCE_LIMIT", "DOCX 解压后超过处理上限");
      const result = await extractRawText({ buffer: bytes });
      const text = result.value.replace(/\r\n?/gu, "\n");
      assertText(text);
      return { kind: "text", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", text, segments: segmentDocument(text), ocrPages: [] };
    }
    if (!TEXT_EXTENSIONS.has(extname(input.filename).toLowerCase())) throw new DocumentError("UNSUPPORTED_TYPE", "支持文字、代码、PDF、DOCX 和 PNG/JPEG/GIF/WebP 图片");
    const decoded = decodeDocumentText(bytes, input.encoding);
    assertText(decoded.text);
    return { kind: "text", mimeType: "text/plain", ...decoded, segments: segmentDocument(decoded.text), ocrPages: [] };
  } catch (error) {
    if (error instanceof DocumentError) throw error;
    throw new DocumentError("PARSE_FAILED", "文件解析失败，请检查文件是否损坏或加密后重试");
  }
}
