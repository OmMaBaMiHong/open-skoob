
import { withLlmCallScope } from "./call-log.js";
import { withMechanicalThinkingPolicy } from "./thinking-policy.js";

/** 结构化输出的解析、截断续传与格式修复；输出参数只接受调用方显式值。 */

/**
 * 统一配置（2026-10-05 用户裁决：参数配置化，调参不动代码）。环境变量覆盖，
 * 默认值=当前拍板值；生产在 compose environment 里改，全站只有这一份。
 */
const envPositiveInt = (name: string, fallback: number): number => {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
};

/** SKOOB_STRUCTURED_MAX_PASSES：首段 + 最多 N 段续传。 */
export const STRUCTURED_MAX_PASSES = envPositiveInt("SKOOB_STRUCTURED_MAX_PASSES", 3);
/** 格式自修复次数上限：修不好是确定性问题，重试没有意义，抛终态。 */
export const STRUCTURED_MAX_REPAIRS = envPositiveInt("SKOOB_STRUCTURED_MAX_REPAIRS", 2);

export interface StructuredCallResult {
  readonly content: string;
  readonly finishReason?: string;
  readonly usage?: { readonly completionTokens?: number; readonly reasoningTokens?: number };
}

export type StructuredCallFn = (
  messages: ReadonlyArray<{ role: "system" | "assistant" | "user"; content: string }>,
  options: { readonly maxTokens?: number; readonly responseFormat?: { readonly type: "json_object" } },
) => Promise<StructuredCallResult>;

export interface CompleteStructuredInput {
  readonly stage: string;
  readonly model: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  /** 解析门：解析+schema 校验，抛错即视为本轮失败（错误信息进修正提示词）。 */
  readonly parse: (content: string) => unknown;
  /** 传输注入：调用方负责 apiKey、responseFormat=json_object、记账与进度流。 */
  readonly call: StructuredCallFn;
  /** 调用方显式输出参数；未传时不添加限制。 */
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
  /** A persisted formal response from the same stage/input; never a completion receipt. */
  readonly resumeContent?: string;
  readonly onProgress?: (message: string) => void;
}

function isTruncatedJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  // 根对象没有收尾 = 被掐断（与网关上报无关，只看产出本身）。
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const char of trimmed) {
    if (escaped) { escaped = false; continue; }
    if (char === "\\") { escaped = true; continue; }
    if (char === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (char === "{" || char === "[") depth += 1;
    if (char === "}" || char === "]") depth -= 1;
  }
  return depth !== 0 || trimmed.endsWith(",") || trimmed.endsWith(":");
}

function isTruncatedResult(result: StructuredCallResult): boolean {
  return result.finishReason === "length" || result.finishReason === "max_tokens" || isTruncatedJson(result.content);
}

export interface CompleteStructuredResult {
  readonly output: unknown;
  /** 拼装后的完整原文（跨续传段）。 */
  readonly content: string;
  readonly passes: number;
  readonly outputChars: number;
}

/**
 * 模型在 JSON 模式下会把传输参数回显成根对象的 `type` 字段（deepseek-flash 2026-10-18
 * 线上实测：`{"type":"json_object","premise":...}`）。它不是业务数据，但 strict schema
 * 会把这份本来完整的分集大纲整份拒收。只在根对象除该回声键外还有内容时剥掉再校验。
 */
function parseWithoutResponseFormatEcho<T>(parse: (content: string) => T, content: string): T {
  try {
    return parse(content);
  } catch (error) {
    let value: unknown;
    try { value = JSON.parse(content); } catch { throw error; }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw error;
    const record = value as Record<string, unknown>;
    if (record.type !== "json_object" || Object.keys(record).length < 2) throw error;
    const rest = { ...record };
    delete rest.type;
    return parse(JSON.stringify(rest));
  }
}

/**
 * 单块结构化产出的续传与格式修正。保留上游错误与取消原因。
 */
export async function completeStructured(input: CompleteStructuredInput): Promise<CompleteStructuredResult> {
  const outputOptions = input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens };
  const baseMessages: Array<{ role: "system" | "assistant" | "user"; content: string }> = [
    { role: "system", content: input.systemPrompt },
    { role: "user", content: input.userPrompt },
  ];

  const continuationMessages = (content: string) => [
    ...baseMessages,
    { role: "assistant" as const, content },
    { role: "user" as const, content: "你上次的输出在中途被截断。从截断处继续输出剩余内容：不要重复已输出部分，不要加说明文字，直接续写，直到 JSON 完整收尾。" },
  ];
  type ParseAttempt = { readonly ok: true; readonly output: unknown } | { readonly ok: false };
  let accumulated = input.resumeContent ?? "", calls = 0;
  let lastError: Error | undefined;
  let firstError: Error | undefined;
  const tryParse = (content: string): ParseAttempt => {
    try {
      return { ok: true, output: parseWithoutResponseFormatEcho(input.parse, content) };
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      lastError = failure;
      firstError ??= failure;
      return { ok: false };
    }
  };
  const appendContinuation = (content: string): ParseAttempt => {
    // A model may answer a suffix request with the complete object. Validate it
    // before concatenation so already-valid work does not cause a paid repair.
    const complete = tryParse(content);
    if (complete.ok) {
      accumulated = content;
      return complete;
    }
    accumulated = `${accumulated}${content}`;
    return tryParse(accumulated);
  };
  if (accumulated) {
    input.signal?.throwIfAborted();
    const restored = tryParse(accumulated);
    if (restored.ok) return { output: restored.output, content: accumulated, passes: 0, outputChars: accumulated.length };
  }
  const restoredNeedsRepair = Boolean(accumulated) && !isTruncatedJson(accumulated);
  for (let pass = 1; pass <= STRUCTURED_MAX_PASSES && !restoredNeedsRepair; pass += 1) {
    input.signal?.throwIfAborted();
    // JSON mode constrains a whole object; a continuation must be an exact suffix.
    calls += 1;
    const continuing = Boolean(accumulated);
    const continuationNode = `${input.stage}.continuation`;
    const runPass = () => input.call(continuing ? continuationMessages(accumulated) : baseMessages,
      { ...outputOptions, ...(!continuing ? { responseFormat: { type: "json_object" as const } } : {}) });
    const result = continuing
      ? await withLlmCallScope({ node: continuationNode }, () => withMechanicalThinkingPolicy(continuationNode, runPass))
      : await runPass();
    const truncated = isTruncatedResult(result);
    if (!continuing) accumulated = result.content;
    const parsed = continuing ? appendContinuation(result.content) : tryParse(accumulated);
    if (parsed.ok) return { output: parsed.output, content: accumulated, passes: pass, outputChars: accumulated.length };
    input.signal?.throwIfAborted();
    if (!truncated || pass === STRUCTURED_MAX_PASSES) break;
    input.onProgress?.(`「${input.stage}」产出较长，正在分次获取剩余内容（第 ${pass + 1} 次）。`);
  }

  // 格式修正有界：最多 STRUCTURED_MAX_REPAIRS 次，把校验错误喂回模型自修复——
  // 修不好说明是模型/提示词层的确定性问题，继续循环也是失败，抛终态交上层分类处理。
  // 但修正本身也可能撞上输出上限（24 集大纲这类大 JSON 单次装不下）：这时接着续传
  // 补齐修正内容，而不是整段重发再被截断，白白丢掉已经生成的部分。
  const repairNode = `${input.stage}.format-repair`;
  const continuationNode = `${input.stage}.continuation`;
  for (let repairPass = 1; repairPass <= STRUCTURED_MAX_REPAIRS; repairPass += 1) {
    input.signal?.throwIfAborted();
    input.onProgress?.(`「${input.stage}」正在自动修正格式（第 ${repairPass}/${STRUCTURED_MAX_REPAIRS} 次）。`);
    calls += 1;
    const repair = await withLlmCallScope({ node: repairNode }, () => withMechanicalThinkingPolicy(repairNode, () => input.call([
      ...baseMessages,
      { role: "assistant", content: accumulated },
      { role: "user", content: `输出校验错误：${lastError?.message}\n\n请修正上述结构问题，保留已有内容和全部字段，返回符合要求的完整 JSON 对象。` },
    ], { ...outputOptions, responseFormat: { type: "json_object" } })));
    accumulated = repair.content;
    let truncated = isTruncatedResult(repair);
    for (let pass = 1; ; pass += 1) {
      const parsed = tryParse(accumulated);
      if (parsed.ok) return { output: parsed.output, content: accumulated, passes: calls, outputChars: accumulated.length };
      input.signal?.throwIfAborted();
      if (!truncated || pass >= STRUCTURED_MAX_PASSES) break;
      input.onProgress?.(`「${input.stage}」修正后的产出仍然较长，正在分次获取剩余内容（第 ${pass + 1} 次）。`);
      calls += 1;
      const continuation = await withLlmCallScope({ node: continuationNode }, () => withMechanicalThinkingPolicy(continuationNode, () => input.call(continuationMessages(accumulated), { ...outputOptions })));
      const complete = appendContinuation(continuation.content);
      if (complete.ok) return { output: complete.output, content: accumulated, passes: calls, outputChars: accumulated.length };
      truncated = isTruncatedResult(continuation);
    }
  }
  const first = firstError?.message, last = lastError?.message ?? "未知";
  throw new Error(`「${input.stage}」连续 ${STRUCTURED_MAX_REPAIRS} 次自动修正后仍不符合输出结构，停止重试。`
    + (first && first !== last ? `最初校验错误：${first}；最后一次：${last}` : `最后一次校验错误：${last}`));
}
