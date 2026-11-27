/*
 * 文本文件的编码探测与解码 —— 全项目统一口径。
 *
 * 拆书母本入库、智能体附件解析、创作侧章节导入共用这一份：中文世界大量
 * 存量 txt 是 GBK/GB2312（无 BOM、严格 UTF-8 校验必然失败），统一用严格
 * GB18030 兜底；GB18030 是 GBK/GB2312 的完整超集，不会漏。
 *
 * 为什么「先 UTF-8 后 GB18030」不会认错：GBK 双字节序列几乎必然违反
 * UTF-8 的续字节规则，严格 UTF-8 校验对 GBK 文件必然失败；而两边都是
 * fatal 校验，不存在"解出乱码还报成功"的中间态。
 *
 * 解码结果一律是内存里的文本（下游存储与模型只认文字）：原始字节不动，
 * 不做任何落盘转码。
 */

/** 无 BOM 场景可探测出的编码。 */
export type LegacyTextEncoding = "utf-8" | "gb18030";

/** 附件解析允许显式指定的全集（比探测多两种带 BOM 的 UTF-16）。 */
export const TEXT_ENCODINGS = ["utf-8", "utf-16le", "utf-16be", "gb18030"] as const;
export type TextEncoding = (typeof TEXT_ENCODINGS)[number];

/**
 * 探测字节流的编码：严格 UTF-8，失败再严格 GB18030，都不行返回 null
 * （交调用方抛各自的业务错误）。
 */
export function detectTextEncoding(bytes: Uint8Array): LegacyTextEncoding | null {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return "utf-8";
  } catch {
    try {
      new TextDecoder("gb18030", { fatal: true }).decode(bytes);
      return "gb18030";
    } catch {
      return null;
    }
  }
}

/** 解码后的统一归一：去 BOM，CRLF/CR 归一成 LF。 */
export function normalizeDecodedText(value: string): string {
  return value.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
}

/**
 * 一条龙：探测 + 严格解码 + 归一。探测失败（既不是 UTF-8 也不是
 * GB18030/GBK）返回 null。
 */
export function decodeTextFile(bytes: Uint8Array): { text: string; encoding: LegacyTextEncoding } | null {
  const encoding = detectTextEncoding(bytes);
  if (!encoding) return null;
  return { text: normalizeDecodedText(new TextDecoder(encoding, { fatal: true }).decode(bytes)), encoding };
}
