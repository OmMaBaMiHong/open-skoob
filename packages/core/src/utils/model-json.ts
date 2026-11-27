import { stripThinkBeforeJson } from "../llm/think-tag-stripper.js";

/**
 * 模型吐出来的 JSON 的容错解析。
 *
 * 线上真实故障（2026-09-22，《万鬼复苏》大纲前仿真连挂 4 次）：
 *   Bad control character in string literal in JSON at position 104
 * 模型在字符串值里直接写了**裸换行**——JSON 规范要求字符串内的控制字符必须
 * 转义（\n / \t / \uXXXX），裸字节一律非法，JSON.parse 直接抛。
 * 对模型来说这是极常见的失手：它在写一段有换行的正文，顺手就按回车了。
 *
 * 修的范围刻意很窄：**只转义字符串字面量内部**的控制字符。结构位置的
 * 换行和缩进是合法的，不能动；转义序列（\\n、\\"）原样保留，不重复转义。
 * 不补括号、不截断、不猜字段——那些是另一类问题，交给各自的 schema 校验。
 */

/** 转义字符串字面量内部的裸控制字符；结构空白与既有转义不动。 */
export function escapeControlCharsInJsonStrings(source: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const char of source) {
    if (!inString) {
      if (char === '"') inString = true;
      out += char;
      continue;
    }
    if (escaped) { out += char; escaped = false; continue; }
    if (char === "\\") { out += char; escaped = true; continue; }
    if (char === '"') { inString = false; out += char; continue; }
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20) {
      out += code === 0x0a ? "\\n" : code === 0x0d ? "\\r" : code === 0x09 ? "\\t"
        : `\\u${code.toString(16).padStart(4, "0")}`;
      continue;
    }
    out += char;
  }
  return out;
}

/** Preserve literal dialogue quotes that cannot close a JSON string at their position. */
function escapeInteriorJsonQuotes(source: string): string {
  let result = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (!inString) {
      if (char === '"') inString = true;
    } else if (escaped) {
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === '"') {
      let next = index + 1;
      while (next < source.length && /\s/u.test(source[next]!)) next += 1;
      if (next === source.length || ":,}]".includes(source[next]!)) inString = false;
      else result += "\\";
    }
    result += char;
  }
  return result;
}

/**
 * 从模型输出里取出 JSON 主体：去掉开头的思考块、代码块围栏、前后说明文字。
 *
 * 这是**所有**模型 JSON 输出的统一入口（2026-09-24）。以前 20 个文件 24 处各写各的：
 * 有的只去围栏，有的只修逗号，只有一处处理 <think>——换一家模型/中转就在没兜住的环节报错。
 * 这里按「输出长什么样」处理，不按厂商：
 * - 开头的 <think>…</think>（含中转只给开标签的未闭合情况）；
 * - 仅剥离包住整份输出的代码围栏，字段里的围栏原样保留；
 * - JSON 前后的说明文字：从第一个 { 或 [ 起，按括号配对（识别字符串与转义）取到对应的结束处；
 *   没有闭合（输出被截断）就取到末尾，交给解析如实报错。
 */
export function extractModelJsonText(raw: string): string {
  const stripped = stripThinkBeforeJson(raw).trim();
  const text = unwrapWholeOutputFence(stripped) ?? stripped;
  const start = text.search(/[[{]/u);
  if (start < 0) return text;
  const { end } = scanJsonContainers(text, start);
  return text.slice(start, end < 0 ? text.length : end + 1).trim();
}

/** Remove a wrapper around the entire output, never a fenced passage inside it. */
export function unwrapWholeOutputFence(content: string): string | undefined {
  // Historical gateways also wrap a root JSON value on a single line.
  const inline = content.match(/^(`{3,}|~{3,})(?:json[ \t]*)?([\[{][^\n]*[\]}])[ \t]*\1[ \t]*$/i);
  if (inline) return inline[2]?.trim();
  const match = content.match(/^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1[ \t]*$/);
  if (!match) return undefined;
  const fence = match[1]!;
  const body = match[2]?.trim();
  if (body?.split("\n").some(line => new RegExp(`^${fence[0]}{${fence.length},}\\s*$`).test(line.trim()))) return undefined;
  return body || undefined;
}

/** Locate the end of a JSON container and track unmatched openers outside strings. */
function scanJsonContainers(text: string, start: number): { end: number; closingSuffix?: string } {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") stack.push(char === "{" ? "}" : "]");
    else if (char === "}" || char === "]") {
      if (stack.pop() !== char) return { end: -1 };
      if (stack.length === 0) return { end: i };
    }
  }
  return { end: -1, closingSuffix: inString ? undefined : stack.reverse().join("") };
}

/** For an explicitly ended payload, recover delimiters only when all values are already present. */
export function closeModelJsonObject(raw: string): string | undefined {
  const stripped = stripThinkBeforeJson(raw);
  const unwrapped = unwrapWholeOutputFence(stripped.trim()) ?? stripped;
  const text = unwrapped.trimEnd();
  const start = text.search(/\S/u);
  if (start < 0 || text[start] !== "{" || /[\[{,:]$/u.test(text)) return undefined;
  const { closingSuffix } = scanJsonContainers(text, start);
  if (!closingSuffix) return undefined;
  const candidate = text + closingSuffix + unwrapped.slice(text.length);
  try {
    parseModelJson(candidate);
    return candidate;
  } catch {
    return undefined;
  }
}

/**
 * 模型 JSON 的统一解析：先取主体（extractModelJsonText），原样解析；失败再依次尝试
 * 窄范围修复——字符串内裸控制字符、尾逗号、全角引号、字符串内部的裸引号——任一成功即返回。
 * 都失败就抛**原始**解析错误（附带主体开头，便于排查），不猜测补全、不造字段。
 */
export function parseModelJson<T = unknown>(raw: string): T {
  const text = extractModelJsonText(raw);
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    const noTrailingCommas = (value: string) => value.replace(/,\s*([}\]])/gu, "$1");
    const variants = [
      escapeControlCharsInJsonStrings(text),
      noTrailingCommas(text),
      noTrailingCommas(escapeControlCharsInJsonStrings(text)),
      noTrailingCommas(escapeControlCharsInJsonStrings(text.replace(/[“”]/gu, '"'))),
    ];
    for (const variant of variants) {
      if (variant === text) continue;
      try { return JSON.parse(variant) as T; } catch { /* 试下一个 */ }
    }
    const quoted = escapeInteriorJsonQuotes(text);
    if (quoted !== text) {
      try { return JSON.parse(escapeControlCharsInJsonStrings(quoted)) as T; } catch { /* Keep the original error. */ }
    }
    throw error;
  }
}

/** 解析失败返回 undefined 的版本：给「解析不了就走降级」的调用方用。 */
export function tryParseModelJson<T = unknown>(raw: string): T | undefined {
  try { return parseModelJson<T>(raw); } catch { return undefined; }
}
