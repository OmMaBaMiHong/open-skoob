/**
 * Smart context filtering for Writer and Auditor prompts.
 *
 * Reduces noise by injecting only relevant parts of truth files.
 * Every filter falls back to the full input if filtering would empty it.
 */

import { DEFAULT_CHAPTER_CADENCE_WINDOW } from "./chapter-cadence.js";
import { estimateTextTokens } from "../llm/provider.js";

export interface ContextCapOptions {
  readonly label: string;
  /** 字符预算（兼容老调用方）。与 maxTokens 二选一；同时传时以 maxTokens 为准。 */
  readonly maxChars?: number;
  /** token 预算（推荐）。优先使用字符数 ÷ 3 的估算值（CJK≈1 token/char, ASCII≈4 chars/token，均值≈3）。 */
  readonly maxTokens?: number;
  readonly headRatio?: number;
}

/**
 * Cap a large context block while keeping the durable setup at the beginning
 * and the latest tail. This prevents long-running books from sending full truth
 * files every chapter while still making the omission visible to the model.
 *
 * 支持 token 预算和字符预算两种模式。token 预算用 estimateTextTokens 把文本
 * 按真实 tokenizer 估算，比字符数更精确。字符预算仍保留给老调用方。
 */
export function capContextBlock(content: string, options: ContextCapOptions): string {
  if (!content || content === "(文件尚未创建)") return content;

  const targetTokens = options.maxTokens;
  const targetChars = options.maxChars;

  // Token 预算模式：先估算全文 token 数，再逐字符扩展直到接近预算。
  // 不用按字符硬切，避免 CJK/ASCII 混合文本的 tokenizer 分布偏差。
  if (targetTokens !== undefined && targetTokens > 0) {
    const totalTokens = estimateTextTokens(content);
    if (totalTokens <= targetTokens) return content;
    // 把 token 预算换算成近似字符预算（按 3 chars/token 均值），然后走 head+tail 截断。
    // 这样保持 capContextBlock 的语义（保留头部+尾部+中间塞 note），
    // 只是用 tokenizer 更精确地决定"截多少"。
    const equivalentChars = Math.max(200, Math.floor(targetTokens * 3));
    return capByCharsWithNote(content, options.label, equivalentChars, estimateTextTokens, totalTokens);
  }

  // 字符预算模式（老路径）
  if (targetChars === undefined || targetChars <= 0) return "";
  if (content.length <= targetChars) return content;
  return capByCharsWithNote(content, options.label, targetChars, undefined, undefined);
}

/** 共用的 head+tail 截断 + note 注入。用字符数做物理切片，note 内容按预算类型变。 */
function capByCharsWithNote(
  content: string,
  label: string,
  maxChars: number,
  estimateTokens: ((text: string) => number) | undefined,
  totalTokens: number | undefined,
): string {
  const omitted = content.length - maxChars;
  const tokenInfo = estimateTokens && totalTokens !== undefined
    ? ` (~${Math.round(totalTokens - estimateTokens(content.slice(0, Math.floor(maxChars * 0.45)) + content.slice(-Math.floor(maxChars * 0.55))))} tokens saved)`
    : "";
  const note = `\n\n[Skoob context budget: omitted about ${omitted} chars${tokenInfo} from ${label}; kept beginning and latest tail.]\n\n`;
  if (maxChars <= note.length + 2) {
    return content.slice(0, maxChars);
  }

  const keepChars = maxChars - note.length;
  const headRatio = clampRatio(0.45);
  const headChars = Math.max(1, Math.floor(keepChars * headRatio));
  const tailChars = Math.max(1, keepChars - headChars);

  return `${content.slice(0, headChars)}${note}${content.slice(-tailChars)}`;
}

/** Filter pending_hooks: remove resolved/closed hooks. */
export function filterHooks(hooks: string): string {
  if (!hooks || hooks === "(文件尚未创建)") return hooks;
  return filterTableRows(hooks, (row) => {
    const lower = row.toLowerCase();
    return !lower.includes("已回收") && !lower.includes("resolved") && !lower.includes("closed");
  });
}

/** Filter chapter_summaries: keep only the most recent N chapters. */
export function filterSummaries(
  summaries: string,
  currentChapter: number,
  keepRecent = DEFAULT_CHAPTER_CADENCE_WINDOW,
): string {
  if (!summaries || summaries === "(文件尚未创建)") return summaries;
  return filterTableRows(summaries, (row) => {
    const match = row.match(/\|\s*(\d+)\s*\|/);
    if (!match) return true;
    return parseInt(match[1]!, 10) > currentChapter - keepRecent;
  });
}

/** Filter subplot_board: remove closed/resolved subplots. */
export function filterSubplots(board: string): string {
  if (!board || board === "(文件尚未创建)") return board;
  return filterTableRows(board, (row) => {
    const lower = row.toLowerCase();
    return !lower.includes("已回收") && !lower.includes("closed") && !lower.includes("resolved") && !lower.includes("已完结");
  });
}

/** Filter emotional_arcs: keep only the most recent N chapters. */
export function filterEmotionalArcs(
  arcs: string,
  currentChapter: number,
  keepRecent = DEFAULT_CHAPTER_CADENCE_WINDOW,
): string {
  if (!arcs || arcs === "(文件尚未创建)") return arcs;
  return filterTableRows(arcs, (row) => {
    const match = row.match(/\|\s*(\d+)\s*\|/);
    if (!match) return true;
    return parseInt(match[1]!, 10) > currentChapter - keepRecent;
  });
}

/**
 * Filter character_matrix: keep only characters mentioned in the volume outline
 * current section + protagonist.
 */
export function filterCharacterMatrix(
  matrix: string,
  volumeOutline: string,
  protagonistName?: string,
): string {
  if (!matrix || matrix === "(文件尚未创建)") return matrix;

  // Extract names from outline
  const names = extractNames(volumeOutline);
  if (protagonistName) names.add(protagonistName);
  if (names.size === 0) return matrix;

  // Split into sections (### 角色档案, ### 相遇记录, ### 信息边界)
  const sections = matrix.split(/(?=^###)/m);
  const filtered = sections.map((section) => {
    const result = filterTableRows(section, (row) => {
      for (const name of names) {
        if (row.includes(name)) return true;
      }
      return false;
    });
    // Keep section even if no matching rows (preserve headers for structure)
    return result;
  });

  const result = filtered.join("\n");
  // Fallback: if filtering removed all data rows, return original
  const dataRowCount = result.split("\n").filter((l) => l.startsWith("|") && !l.includes("---") && !isHeaderRow(l)).length;
  return dataRowCount > 0 ? result : matrix;
}

/**
 * Extract character names from text.
 * Chinese: 2-4 char sequences before punctuation.
 * English: Capitalized words 3+ chars.
 */
function extractNames(text: string): Set<string> {
  const names = new Set<string>();

  // Chinese names
  const cnRegex = /[\u4e00-\u9fff]{2,4}(?=[，、。：\s]|$)/g;
  let match: RegExpExecArray | null;
  while ((match = cnRegex.exec(text)) !== null) {
    names.add(match[0]);
  }

  // English names
  const enRegex = /\b[A-Z][a-z]{2,}\b/g;
  while ((match = enRegex.exec(text)) !== null) {
    names.add(match[0]);
  }

  return names;
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 0.45;
  return Math.min(0.8, Math.max(0.2, value));
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function isHeaderRow(line: string): boolean {
  // First data-like row in a table (contains column names)
  return /^\|\s*(章节|角色|支线|hook_id|Chapter|Character|Subplot)/i.test(line);
}

/**
 * Generic markdown table row filter.
 * Keeps header rows + separator rows + rows passing the predicate.
 * Falls back to original if filtering empties all data rows.
 */
function filterTableRows(content: string, predicate: (row: string) => boolean): string {
  const lines = content.split("\n");
  const nonTableLines: string[] = [];
  const headerLines: string[] = [];
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line.startsWith("|")) {
      nonTableLines.push(line);
    } else if (line.includes("---") || isHeaderRow(line)) {
      headerLines.push(line);
    } else {
      dataLines.push(line);
    }
  }

  const filtered = dataLines.filter(predicate);

  // Fallback: if no rows pass, return original
  if (filtered.length === 0 && dataLines.length > 0) {
    return content;
  }

  return [...nonTableLines, ...headerLines, ...filtered].join("\n");
}
