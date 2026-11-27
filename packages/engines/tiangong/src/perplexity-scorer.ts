/**
 * 打分模型适配器 —— 从 OpenAI 兼容后端取**已有文本**的逐 token logprob。
 *
 * 调用形态是 legacy completions 的 teacher forcing：
 *
 *   POST {baseUrl}/completions
 *   { model, prompt: <待检文本>, max_tokens: 1, echo: true,
 *     logprobs: k, prompt_logprobs: k }
 *
 * `echo:true` / `prompt_logprobs` 让后端把 **prompt 本身**每个位置的 token
 * 概率回显出来。请求里两个字段都带上：不同后端认的不是同一个。
 *
 * ## 后端实测（2026-09，本机验证过的结论，别再重复踩）
 *
 *   | 后端 | 结果 |
 *   |---|---|
 *   | **vLLM / SGLang** | ✅ `prompt_logprobs` 可用，首选 |
 *   | **OpenAI `gpt-3.5-turbo-instruct`** | ✅ legacy echo 可用 |
 *   | **LM Studio**（本机 1234 端口） | ❌ `max_tokens:0` 直接报 schema 错；给 1 则 `logprobs` 恒为 null |
 *   | **llama.cpp `llama-server`** | ❌ OpenAI 兼容层忽略 `echo`，只回**生成**那 1 个 token 的 logprob |
 *   | **DeepSeek 及绝大多数国内 chat API** | ❌ 只有 /chat/completions，logprobs 只覆盖生成 token |
 *
 * 所以打分模型要单独部署（vLLM 起一台基座模型最省事），不能复用写书那台。
 */
import { fetchWithProxy } from "./utils/proxy-fetch.js";
import type { TokenScore } from "./perplexity.js";

export interface ScorerConfig {
  /** OpenAI 兼容 base URL，需含 /v1，例如 `http://127.0.0.1:1234/v1`。 */
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  /** 取 top-k 候选用于算 rank；0 = 不要（rank 类特征随之不可用）。默认 5。 */
  readonly topLogprobs?: number;
  readonly proxyUrl?: string;
  readonly timeoutMs?: number;
}

export class ScorerUnavailableError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
    this.name = "ScorerUnavailableError";
  }
}

/**
 * logprobs 的返回形状有三套，实测各家都不一样，必须全认：
 *
 * 1. **legacy completions**（OpenAI / vLLM / SGLang）
 *    `{ tokens: [...], token_logprobs: [...], top_logprobs: [{tok: lp}] }`
 * 2. **chat 风格 content[]**（llama.cpp 的 OpenAI 兼容层）
 *    `{ content: [{ token, logprob, top_logprobs: [{token, logprob}] }] }`
 * 3. **vLLM prompt_logprobs**（choices[].prompt_logprobs，键是 token id）
 *    `[ null, { "13": {logprob, decoded_token, rank} }, ... ]`
 */
interface EchoLogprobs {
  readonly tokens?: ReadonlyArray<string>;
  readonly token_logprobs?: ReadonlyArray<number | null>;
  readonly top_logprobs?: ReadonlyArray<Record<string, number> | null>;
  readonly token_ranks?: ReadonlyArray<number | null>;
  readonly content?: ReadonlyArray<{
    readonly token?: string;
    readonly logprob?: number;
    readonly top_logprobs?: ReadonlyArray<{ readonly token?: string; readonly logprob?: number }>;
  }>;
}

/** vLLM 的 prompt_logprobs：每个位置一张 {tokenId: {logprob, rank, decoded_token}} 表。 */
type VllmPromptLogprobs = ReadonlyArray<
  Record<string, { readonly logprob?: number; readonly rank?: number; readonly decoded_token?: string }> | null
>;

/**
 * 把 top_logprobs 换算成实际 token 的排名。
 *
 * top-k 里找得到就用它在 k 个候选里的名次；找不到说明实际 token 排在 k 名开外，
 * 此时**不能**假装是 k+1（真实排名可能是几千），返回 null 让上层把这个位置
 * 排除在 rank 类特征之外。
 */
function rankOf(
  token: string,
  logprob: number,
  top: Record<string, number> | null | undefined,
): number | null {
  if (!top) return null;
  const entries = Object.entries(top);
  if (entries.length === 0) return null;
  const sorted = [...entries].sort((a, b) => b[1] - a[1]);
  const idx = sorted.findIndex(([t]) => t === token);
  if (idx >= 0) return idx + 1;
  // token 不在 top-k 里：真实排名可能是几十也可能是几万，k+1 是瞎猜。
  // 返回 null，让这个位置整体退出 rank 类特征的统计。
  void logprob;
  return null;
}

/** 可审计的全文覆盖证据；缺失时不推断为完整。 */
export interface ScoringCoverage {
  readonly inputTokens: number;
  readonly scoredTokens: number;
  readonly expectedScoredTokens: number;
  readonly coverage: number;
  readonly windowCount: number;
  readonly modelId: string;
  readonly modelRevision: string;
  readonly featureVersion: string;
  readonly contextWindow: number;
  readonly stride: number;
}

export interface TextScores {
  readonly tokens: ReadonlyArray<TokenScore>;
  readonly coverage: ScoringCoverage | null;
}

export function validateScoringCoverage(raw: unknown, count: number, model: string): ScoringCoverage | null {
  if (raw === undefined || raw === null) return null;
  const v = raw as ScoringCoverage;
  const integers = [v.inputTokens, v.scoredTokens, v.expectedScoredTokens, v.windowCount, v.contextWindow, v.stride];
  if (!integers.every(n => Number.isSafeInteger(n) && n >= 0)
    || v.inputTokens < 2 || v.windowCount < 1 || v.contextWindow < 2 || v.stride < 1 || v.stride >= v.contextWindow
    || v.expectedScoredTokens !== v.inputTokens - 1 || v.scoredTokens !== count
    || v.scoredTokens !== v.expectedScoredTokens || v.coverage !== 1
    || v.modelId !== model || typeof v.modelRevision !== "string" || !v.modelRevision.trim() || v.featureVersion !== "full-token-v2") {
    throw new ScorerUnavailableError("打分覆盖证据无效或正文未完整计分；本次不输出概率。请检查打分服务版本与截断设置。");
  }
  return v;
}

/** 超时同时覆盖响应头和响应体读取。 */
export async function scoreText(text: string, config: ScorerConfig): Promise<TextScores> {
  const base = config.baseUrl.replace(/\/+$/u, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? 120_000);
  try {
    const response = await fetchWithProxy(`${base}/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}) },
      body: JSON.stringify({ model: config.model, prompt: text, max_tokens: 1, echo: true,
        prompt_logprobs: config.topLogprobs ?? 5, logprobs: config.topLogprobs ?? 5, temperature: 0 }),
      signal: controller.signal,
    }, config.proxyUrl);
    if (!response.ok) {
      const body = await response.text();
      throw new ScorerUnavailableError(`打分模型返回 ${response.status}：${body.slice(0, 300)}`,
        response.status === 404 ? "该后端没有 /completions teacher forcing 接口。" : undefined);
    }
    const data = await response.json() as {
      scoring?: unknown;
      prompt_token_ids?: ReadonlyArray<number>;
      choices?: ReadonlyArray<{ logprobs?: EchoLogprobs | null; prompt_logprobs?: VllmPromptLogprobs | null; prompt_token_ids?: ReadonlyArray<number> }>;
    };
    const choice = data.choices?.[0];
    const tokens = parseTokenScores(choice?.logprobs ?? null, choice?.prompt_logprobs ?? null, choice?.prompt_token_ids ?? data.prompt_token_ids);
    if (tokens.length === 0) throw new ScorerUnavailableError("打分模型没有回可用的 prompt logprobs；生成 token 的 chat logprobs 不能用于正文检测。");
    return { tokens, coverage: validateScoringCoverage(data.scoring, tokens.length, config.model) };
  } catch (error) {
    if (error instanceof ScorerUnavailableError) throw error;
    const cause = error instanceof Error ? error.cause as { code?: string; errors?: Array<{ code?: string }> } | undefined : undefined;
    const code = cause?.code ?? cause?.errors?.[0]?.code;
    const reason = controller.signal.aborted ? "请求超时"
      : code === "ECONNREFUSED" ? "连接被拒绝，打分服务可能未启动"
      : code === "ENOTFOUND" || code === "EAI_AGAIN" ? "服务地址解析失败" : "网络连接或响应解析失败";
    let target = "已配置的打分服务";
    try { const url = new URL(base); target = `${url.origin}${url.pathname.replace(/\/+$/u, "")}/completions`; } catch { /* 不回显凭据 */ }
    throw new ScorerUnavailableError(`打分模型请求失败：${reason}（${target}）。`, "请检查打分服务进程、监听端口及网络连接，然后重试检测。");
  } finally { clearTimeout(timer); }
}

/** 旧调用兼容；公开报告应使用 scoreText 保留覆盖证据。 */
export async function scoreTokens(text: string, config: ScorerConfig): Promise<ReadonlyArray<TokenScore>> {
  return (await scoreText(text, config)).tokens;
}

/** 只接受实际 prompt token；缺少实际 ID 时不能从 top-k 猜测。 */
export function parseTokenScores(
  lp: EchoLogprobs | null,
  promptLogprobs: VllmPromptLogprobs | null,
  promptTokenIds?: ReadonlyArray<number>,
): ReadonlyArray<TokenScore> {
  const out: TokenScore[] = [];
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n <= 0;
  if (lp?.tokens && lp.token_logprobs) {
    if (lp.tokens.length !== lp.token_logprobs.length || lp.token_logprobs[0] !== null) return [];
    for (let i = 1; i < lp.tokens.length; i += 1) {
      const logprob = lp.token_logprobs[i];
      if (!valid(logprob)) throw new ScorerUnavailableError(`prompt 第 ${i + 1} 个 token 未正确计分。`);
      const token = lp.tokens[i] ?? "";
      const exact = lp.token_ranks?.[i];
      out.push({ token, logprob, rank: typeof exact === "number" && Number.isSafeInteger(exact) && exact >= 1
        ? exact : rankOf(token, logprob, lp.top_logprobs?.[i]) });
    }
    return out;
  }
  if (promptLogprobs) {
    if (!promptTokenIds || promptTokenIds.length !== promptLogprobs.length || promptLogprobs[0] !== null) return [];
    for (let i = 1; i < promptLogprobs.length; i += 1) {
      const actual = promptLogprobs[i]?.[String(promptTokenIds[i])];
      if (!actual || !valid(actual.logprob)) throw new ScorerUnavailableError(`prompt 第 ${i + 1} 个位置缺少实际 token 的 logprob。`);
      out.push({ token: actual.decoded_token ?? "", logprob: actual.logprob,
        rank: typeof actual.rank === "number" && Number.isSafeInteger(actual.rank) && actual.rank >= 1 ? actual.rank : null });
    }
  }
  return out;
}

/**
 * 探活：确认这个后端真的能做 teacher forcing。
 *
 * 配置页/启动时先探一次，比等用户提交一篇 2000 字才报错要好。
 */
export async function probeScorer(config: ScorerConfig): Promise<
  { ok: true; tokens: number } | { ok: false; reason: string; hint?: string }
> {
  try {
    const scores = await scoreTokens("人类的悲欢并不相通，我只觉得他们吵闹。", {
      ...config, timeoutMs: config.timeoutMs ?? 30_000,
    });
    return { ok: true, tokens: scores.length };
  } catch (error) {
    if (error instanceof ScorerUnavailableError) {
      return { ok: false, reason: error.message, ...(error.hint ? { hint: error.hint } : {}) };
    }
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
