import { describeModelError, relayModelError } from "./model-error.js";
import { classifyWorkflowError } from "../workflow/retry-policy.js";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { recordCostAttempt, captureGatewayRequestId } from "./cost-context.js";
import { callerSite, currentLlmCallScope, logLlmCall, noteLlmErrorResponse } from "./call-log.js";
import { withModelAdmission } from "./model-admission.js";
import type { LLMConfig } from "../models/project.js";
import {
  streamSimple as piStreamSimple,
  completeSimple as piCompleteSimple,
} from "@earendil-works/pi-ai/compat";
import type {
  Api as PiApi,
  Model as PiModel,
  Context as PiContext,
  AssistantMessageEvent,
  Usage as PiUsage,
} from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { createVisibleThinkingReader } from "./visible-thinking.js";
import { resolveServiceBaseUrl, resolveServicePreset } from "./service-presets.js";
import { UNIFIED_CONTEXT_WINDOW_TOKENS } from "./model-defaults.js";
import { getEndpoint } from "./providers/index.js";
import { lookupModel } from "./providers/lookup.js";
import { fetchWithProxy } from "../utils/proxy-fetch.js";
import { abortableDelay } from "../utils/abortable-delay.js";
import { isApiKeyOptionalForEndpoint } from "../utils/llm-endpoint-auth.js";
import { isLlmStubEnabled, stubChatCompletion } from "../agent/llm-stub.js";
import { createLeadingThinkTagStripper, stripLeadingThinkBlock } from "./think-tag-stripper.js";
import { resolveThinkingEnabled } from "./thinking-policy.js";
import { resolveRequestCapabilities, resolveThinkingPatch } from "./model-capabilities.js";
import {
  llmUsageFromNativeTokens,
  llmUsageFromPiUsage,
  resolveOfficialPricingModel,
  type LLMUsage,
} from "./usage-cost.js";


// === Streaming Monitor Types ===

export interface StreamProgress {
  readonly elapsedMs: number;
  readonly totalChars: number;
  readonly chineseChars: number;
  readonly status: "streaming" | "done";
  /** 思考（reasoning）流：有增量时 phase=reasoning 且带 reasoningDelta。 */
  readonly phase?: "reasoning" | "answer";
  readonly reasoningDelta?: string;
  readonly reasoningChars?: number;
}

export type OnStreamProgress = (progress: StreamProgress) => void;

const SKOOB_USER_AGENT = "Skoob/1.3.5";
const UNKNOWN_MODEL_FALLBACK_MAX_TOKENS = 8192 * 3;

/**
 * 传输层瞬时重试次数(502/503/429 等),即单次 `chatCompletion` 最多额外重发
 * 的次数——总上游调用数为 `1 + PROVIDER_TRANSIENT_RETRY_COUNT`。
 *
 * 导出是为了让**编排预算可观测**:`WorkflowBudget.maxAttemptsPerStep` 只统计
 * harness 层的 step 重试,看不见这一层;调用方(如 studio 的 creation-loop
 * budget)据此显式为瞬时抖动预留余量,而不是各处硬编码一个魔数。
 * 修改此值会同步影响依赖它推导的预算,请勿改成与实际重试逻辑不符的数字。
 */
export const PROVIDER_TRANSIENT_RETRY_COUNT = 2;

function isByteString(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 255) return false;
  }
  return true;
}

function isValidHeaderName(value: string): boolean {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(value);
}

function sanitizeHttpHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) return undefined;
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!isValidHeaderName(key)) continue;
    if (!isByteString(value)) continue;
    sanitized[key] = value;
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function mergeUserAgent(headers?: Record<string, string>): Record<string, string> {
  return { "User-Agent": SKOOB_USER_AGENT, ...(sanitizeHttpHeaders(headers) ?? {}) };
}

export function createStreamMonitor(
  onProgress?: OnStreamProgress,
  intervalMs: number = 30000,
): { readonly onChunk: (text: string) => void; readonly onReasoning: (text: string) => void; readonly stop: () => void } {
  let totalChars = 0;
  let chineseChars = 0;
  let reasoningChars = 0;
  let pendingReasoning = "";
  let reasoningTimer: ReturnType<typeof setTimeout> | undefined;
  const startTime = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;

  /** 思考增量 ~180ms 聚合后立即上抛（不等周期性 tick），供 UI 流式展示。 */
  const flushReasoning = () => {
    reasoningTimer = undefined;
    if (!onProgress || !pendingReasoning) return;
    onProgress({
      elapsedMs: Date.now() - startTime,
      totalChars,
      chineseChars,
      reasoningChars,
      status: "streaming",
      phase: "reasoning",
      reasoningDelta: pendingReasoning,
    });
    pendingReasoning = "";
  };

  if (onProgress) {
    timer = setInterval(() => {
      onProgress({
        elapsedMs: Date.now() - startTime,
        totalChars,
        chineseChars,
        status: "streaming",
      });
    }, intervalMs);
  }

  return {
    onChunk(text: string): void {
      totalChars += text.length;
      chineseChars += (text.match(/[\u4e00-\u9fff]/g) || []).length;
    },
    onReasoning(text: string): void {
      if (!onProgress || !text) return;
      reasoningChars += text.length;
      pendingReasoning += text;
      reasoningTimer ??= setTimeout(flushReasoning, 180);
    },
    stop(): void {
      if (reasoningTimer !== undefined) {
        clearTimeout(reasoningTimer);
        flushReasoning();
      }
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      onProgress?.({
        elapsedMs: Date.now() - startTime,
        totalChars,
        chineseChars,
        status: "done",
      });
    },
  };
}

// === Shared Types ===

export interface LLMResponse {
  readonly finishReason?: string;
  readonly content: string;
  readonly usage: LLMUsage;
  /** False for missing native usage or unproven empty Pi usage; business fallback is retained. */
  readonly usageReported?: boolean;
}

export interface LLMMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface LLMClient {
  readonly provider: "openai" | "anthropic";
  readonly service?: string;
  readonly configSource?: LLMConfig["configSource"];
  readonly apiFormat: "chat" | "responses";
  readonly stream: boolean;
  readonly proxyUrl?: string;
  readonly idempotencyHeader?: string;
  readonly _piModel?: PiModel<PiApi> & { readonly outputLimitKnown?: boolean };
  readonly _apiKey?: string;
  readonly defaults: {
    readonly temperature: number;
    /**
     * 模型输出能力元数据，不作为调用方未传 maxTokens 时的请求默认值。
     */
    readonly maxTokens: number;
    readonly thinkingBudget: number;
    readonly extra: Record<string, unknown>;
  };
}

// === Factory ===

export function createLLMClient(config: LLMConfig): LLMClient {
  // C1 (v2.0.0)：config.maxTokens / maxTokensCap 已删除；defaults.maxTokens 完全从 modelCard 推导。
  const _earlyCard = lookupModel(config.service ?? "custom", config.model);
  const defaults = {
    temperature: config.temperature ?? 0.7,
    maxTokens: _earlyCard?.maxOutput ?? UNKNOWN_MODEL_FALLBACK_MAX_TOKENS,
    thinkingBudget: config.thinkingBudget ?? 0,
    extra: config.extra ?? {},
  };

  const apiFormat = config.apiFormat ?? "chat";
  const stream = config.stream ?? true;

  // --- Build pi-ai Model object ---
  const serviceName = config.service ?? "custom";
  const preset = resolveServicePreset(serviceName);
  const skoobProvider = getEndpoint(serviceName);
  const modelCard = lookupModel(serviceName, config.model);

  const piApi = resolvePiApi(serviceName, config.apiFormat, (serviceName === "custom" && config.provider === "anthropic"
    ? "anthropic-messages" : skoobProvider?.api ?? preset?.api) as PiApi) as PiApi;
  const baseUrl = resolveServiceBaseUrl(serviceName, config.baseUrl);
  const extraHeaders = serviceName === "gaotk"
    ? mergeUserAgent(config.headers ?? parseEnvHeaders())
    : sanitizeHttpHeaders(config.headers ?? parseEnvHeaders());
  // DeepSeek 官方 endpoint 已从内置目录下线;存量 deepseek 服务以 baseUrl 识别,
  // V4 系列默认思考,需显式关闭(thinkingFormat=deepseek 由 resolveProviderCompat 注入)。
  const isDeepseekOfficial = detectDeepseekOfficialEndpoint(skoobProvider?.id, baseUrl);
  const compat = piApi === "openai-completions"
    ? resolveProviderCompat(skoobProvider, baseUrl, isDeepseekOfficial)
    : undefined;
  const hasProviderThinkingControl = isDeepseekOfficial
    && /^deepseek-v4-(?:flash|pro)$/u.test(config.model);

  const provider = config.provider === "anthropic" ? "anthropic" : "openai";
  // pi-ai provider 字段：大多数情况 pi-ai 会按 baseUrl 自动嗅探（openrouter.ai / api.z.ai /
  // api.x.ai / deepseek.com / anthropic.com 等）。这里只列 pi-ai 嗅探不到、需要显式指定的少数情况。
  let piProvider: string;
  if (skoobProvider?.id === "google") piProvider = "google";
  else if (skoobProvider?.id === "zhipu") piProvider = "zai";
  else if (skoobProvider?.id === "openrouter") piProvider = "openrouter";
  else if (skoobProvider?.id === "githubCopilot") piProvider = "githubCopilot";
  else if (skoobProvider?.id === "ollama") piProvider = "ollama";
  else if (skoobProvider?.api === "anthropic-messages") piProvider = "anthropic";
  else piProvider = provider;

  const piModel: PiModel<PiApi> & { outputLimitKnown?: boolean } = {
    id: modelCard?.deploymentName ?? config.model,
    name: config.model,
    api: piApi,
    provider: piProvider,
    baseUrl,
    // DeepSeek V4 defaults to thinking unless the request explicitly disables it.
    // Other providers retain the existing opt-in behavior to avoid reasoning-content leaks.
    reasoning: hasProviderThinkingControl || (config.thinkingBudget ?? 0) > 0,
    // 能力声明放开到 text+image（用户裁决 2026-09-09：Agent 支持图片输入是基础能力，
    // 不为具体模型做适配——模型不支持视觉时会返回模型错误，前端/会话按错误呈现）。
    input: ["text", "image"] as ("text" | "image")[],
    cost: resolveOfficialPricingModel({ service: serviceName, model: config.model, baseUrl })?.cost
      ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: modelCard?.contextWindowTokens ?? UNIFIED_CONTEXT_WINDOW_TOKENS,
    maxTokens: modelCard?.maxOutput ?? UNKNOWN_MODEL_FALLBACK_MAX_TOKENS,
    ...(extraHeaders ? { headers: extraHeaders } : {}),
    outputLimitKnown: typeof modelCard?.maxOutput === "number" && modelCard.maxOutput > 0,
    ...(compat ? { compat } : {}),
  };

  return {
    provider,
    service: serviceName,
    configSource: config.configSource,
    apiFormat,
    stream,
    proxyUrl: config.proxyUrl,
    idempotencyHeader: config.idempotencyHeader,
    _piModel: piModel,
    _apiKey: config.apiKey,
    defaults,
  };
}

function resolvePiApi(
  serviceName: string,
  apiFormat: LLMConfig["apiFormat"] | undefined,
  presetApi: PiApi | undefined,
): PiApi {
  if (serviceName === "custom" && presetApi !== "anthropic-messages") {
    return apiFormat === "responses" ? "openai-responses" : "openai-completions";
  }
  return (presetApi ?? "openai-completions") as PiApi;
}

/** DeepSeek 官方 endpoint 判定（厂商 bank 下线后以 baseUrl 识别）——全库唯一，service-resolver 与传输层共用。 */
export function detectDeepseekOfficialEndpoint(providerId: string | undefined, baseUrl: string): boolean {
  return providerId === "deepseek" || baseUrl === "https://api.deepseek.com";
}

/** provider 兼容层注入的唯一实现（治理 P2-3 合一）：service-resolver 与 createLLMClient 共用，禁止再出第二份。 */
export function resolveProviderCompat(
  provider: ReturnType<typeof getEndpoint> | undefined,
  baseUrl: string,
  isDeepseekOfficial = false,
): Record<string, unknown> | undefined {
  const compat = {
    ...(provider?.compat ?? {}),
    ...(isDeepseekOfficial ? { thinkingFormat: "deepseek", requiresAssistantAfterToolResult: true } : {}),
    ...(baseUrl.includes("generativelanguage.googleapis.com") ? { supportsStore: false } : {}),
  };
  return Object.keys(compat).length > 0 ? compat : undefined;
}

function parseEnvHeaders(): Record<string, string> | undefined {
  const raw = process.env.SKOOB_LLM_HEADERS;
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch {
    // not JSON — treat as single "Key: Value" pair
    const idx = raw.indexOf(":");
    if (idx > 0) {
      return { [raw.slice(0, idx).trim()]: raw.slice(idx + 1).trim() };
    }
  }
  return undefined;
}

// === Partial Response（流式生成中途被掐断）===
// 语义：内容不完整、不可信。由 withTransientLLMRetry 整体重新生成；
// 重试耗尽后如实抛错。绝不把半截内容当成功返回（那会产出写到一半就
// 结束的章节/设定文件）。partialContent 仅用于错误诊断。

export class PartialResponseError extends Error {
  readonly partialContent: string;
  constructor(partialContent: string, cause: unknown) {
    super(`Stream interrupted after ${partialContent.length} chars: ${String(cause)}`, { cause });
    this.name = "PartialResponseError";
    this.partialContent = partialContent;
  }
}

/** A local output consumer failed; the upstream request must not be regenerated. */
export class LLMOutputSinkError extends Error {
  constructor(cause: unknown) {
    super(`Formal output could not be persisted: ${String(cause)}`, { cause });
    this.name = "LLMOutputSinkError";
  }
}

function createAnswerStream(monitor: ReturnType<typeof createStreamMonitor>, onTextDelta?: (text: string) => unknown) {
  let stripper = createLeadingThinkTagStripper();
  let reportedReasoning = 0;
  let sinkChain: Promise<void> = Promise.resolve();
  let sinkError: unknown;
  const reportReasoning = (reasoning = stripper.reasoning()) => {
    monitor.onReasoning(reasoning.slice(reportedReasoning));
    reportedReasoning = reasoning.length;
  };
  const drainSink = async () => {
    await sinkChain;
    if (sinkError !== undefined) {
      const cause = sinkError;
      sinkError = undefined;
      throw new LLMOutputSinkError(cause);
    }
  };
  const publish = async (text: string, waitForSink = false) => {
    if (sinkError !== undefined) await drainSink();
    if (text) {
      monitor.onChunk(text);
      if (onTextDelta) {
        sinkChain = sinkChain.then(async () => {
          if (sinkError !== undefined) return;
          try { await onTextDelta(text); }
          catch (error) { sinkError = error; }
        });
      }
    }
    if (waitForSink) await drainSink();
    return text;
  };
  return {
    push: (text: string) => publish(stripper.push(text), false),
    flush: () => {
      const text = stripper.flush();
      reportReasoning();
      return publish(text, true);
    },
    complete: (text: string) => {
      // 还未发出正文时，以终态全文替换增量缓冲，避免半截标签或 JSON 重复拼入答案。
      stripper.flush();
      const priorReasoning = stripper.reasoning();
      stripper = createLeadingThinkTagStripper();
      const content = stripper.push(text) + stripper.flush();
      reportReasoning(stripper.reasoning() || priorReasoning);
      return publish(content, true);
    },
  };
}

// === Empty Response（请求完成但正文为空）===
// 典型场景：思考模型把整段输出都花在 reasoning_content 上，或 DeepSeek JSON 模式
// 偶发空 content。这是一次性的上游抖动，没有向用户吐过任何正文，整体重试是安全的。
export class EmptyLLMResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmptyLLMResponseError";
  }
}

/** A supplier-confirmed reasoning-only failure is the same recoverable empty answer. */
function providerResponseError(message: string, content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>, status?: number): Error {
  const responseStatus = status ?? httpStatusOf(undefined, message);
  if (responseStatus !== 401 && responseStatus !== 403
    && message.includes("Upstream returned reasoning without an answer or tool call.")
    && (!content || content.every(block => block.type === "thinking" || (block.type === "text" && !block.text)))) {
    return new EmptyLLMResponseError(`LLM returned empty response: ${message}`);
  }
  return new Error(message);
}

/** 网络/连接层错误；是否已在上游执行不能仅凭连接错误判断。 */
export class LLMConnectionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LLMConnectionError";
  }
}

class ModelRequestRejectedError extends Error {
  readonly status = 400;
}

export class ContextWindowExceededError extends Error {
  readonly estimatedInputTokens: number;
  readonly reservedOutputTokens: number;
  readonly contextWindow: number;

  constructor(params: {
    readonly estimatedInputTokens: number;
    readonly reservedOutputTokens: number;
    readonly contextWindow: number;
    readonly model: string;
  }) {
    super(
      // 终态文案说人话（2026-10-05 用户裁决）：不再出现「请压缩上下文」这类用户
      // 听不懂的指令——正常路径已在 context-overflow 阶梯里自动整理后重试，
      // 能走到这条报错说明自动整理后仍放不下，给出的是可点按的出路。
      `这次要携带的内容约 ${params.estimatedInputTokens} token，` +
      `超出模型「${params.model}」一次能读的上限（${params.contextWindow}），自动整理后仍放不下。` +
      `可在当前对话框换一个上下文更大的模型重试。`,
    );
    this.name = "ContextWindowExceededError";
    this.estimatedInputTokens = params.estimatedInputTokens;
    this.reservedOutputTokens = params.reservedOutputTokens;
    this.contextWindow = params.contextWindow;
  }
}

/** Keys managed by the provider layer — prevent extra from overriding them. */
const RESERVED_KEYS = new Set(["max_tokens", "temperature", "model", "messages", "stream"]);

// —— Retry-After 提示（429/503 响应头，审计 P1-G：退避不读服务端要求会重试过密） ——
// 提示挂在「本次尝试」的异步作用域上（AsyncLocalStorage），而不是模块级变量：
// 并发请求之间不会互相串值；retry:false 的调用不在任何重试作用域里，捕获即丢弃、不残留。
const retryHintStore = new AsyncLocalStorage<{ ms: number }>();

/** 解析 Retry-After 头：秒数或 HTTP-date，封顶 120s；无头/非法返回 0。 */
function parseRetryAfterMs(headers: { get(name: string): string | null } | undefined | null): number {
  const raw = headers?.get?.("retry-after");
  if (!raw) return 0;
  const seconds = Number(raw.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.ceil(seconds * 1000), 120_000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.min(Math.max(0, at - Date.now()), 120_000) : 0;
}

/** 在拿到响应头处调用（与 captureGatewayRequestId 同一位置）：写入当前尝试的提示槽。 */
function captureRetryAfterHint(headers: { get(name: string): string | null } | undefined | null): void {
  const slot = retryHintStore.getStore();
  if (!slot) return;
  const ms = parseRetryAfterMs(headers);
  if (ms > 0) slot.ms = ms;
}

/** 错误文案兜底：`retry-after: 12` / `"retry_after": 30` 之类的内联数字（秒）。 */
function retryAfterFromErrorText(text: string): number {
  const match = text.match(/retry[-_ ]after"?\s*[:=]\s*"?(\d{1,5})/i);
  const seconds = match?.[1] ? Number(match[1]) : 0;
  return seconds > 0 ? Math.min(seconds * 1000, 120_000) : 0;
}

function stripReservedKeys(extra: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (!RESERVED_KEYS.has(key)) result[key] = value;
  }
  return result;
}

// === Fixed-Temperature Model Clamp ===
//
// 部分 thinking 模型（如 Moonshot kimi-k2.5/k2.6、kimi-k2-thinking）的 API
// 硬要求 temperature === 1，其他值会被直接 400 拒绝（Moonshot 返回
// `invalid temperature: only 1 is allowed for this model`）。
//
// skoob 让 writer/validator/architect 各自带 per-call 温度（0.1~1.5），
// 所以 provider 层统一夹制：如果 bank 里模型卡标了 temperature 字段，
// 就把 per-call 温度 clamp 到那个值，并对每个模型名打一次 warning。
//
// 这个字段只表达"服务端硬约束"，普通模型不要标，避免误伤 per-call 调参。

const warnedFixedTemperatureModels = new Set<string>();

// 厂商 endpoint 目录已收敛,但部分模型的 temperature=1 是上游 API 硬约束,
// 与 bank 卡片无关——这里维护一份独立硬约束表(原先来自 moonshot 卡片)。
const FIXED_TEMPERATURE_MODELS: ReadonlyMap<string, number> = new Map([
  ["kimi-k2.5", 1],
  ["kimi-k2.6", 1],
  ["kimi-k2-thinking", 1],
  ["kimi-k2-thinking-turbo", 1],
  // kimi-k3 全系同样只收 temperature=1（2026-10-08 线上用户直连 Moonshot 实测 400）。
  ["kimi-k3", 1],
]);

export function clampTemperatureForModel(
  service: string | undefined,
  model: string,
  requested: number,
): number {
  const card = service ? lookupModel(service, model) : undefined;
  // kimi-k3 衍生名（如 kimi-k3-thinking）走前缀兜底，别等用户撞了 400 再补表。
  const familyLocked = model.startsWith("kimi-k3") ? 1 : undefined;
  const locked = card?.temperature ?? FIXED_TEMPERATURE_MODELS.get(model) ?? familyLocked;
  if (locked === undefined) return requested;
  if (requested === locked) return locked;
  if (!warnedFixedTemperatureModels.has(model)) {
    warnedFixedTemperatureModels.add(model);
    console.warn(
      `[skoob] 模型 "${model}" API 要求 temperature=${locked}，已 clamp（原值 ${requested}）`,
    );
  }
  return locked;
}

// 仅测试用：清空 warning 去重集合。
export function __resetFixedTemperatureWarnings(): void {
  warnedFixedTemperatureModels.clear();
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const cjk = text.match(/[\u3400-\u9fff]/g)?.length ?? 0;
  const nonCjk = text.length - cjk;
  return Math.ceil(cjk + nonCjk / 4);
}

function reportedTokenCount(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Pi supplies an empty usage object without exposing whether the supplier reported it. */
function observedPiUsage(usage: PiUsage | undefined): boolean {
  return Boolean(usage && [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens].some(value => Number.isFinite(value) && value > 0));
}

function estimateJsonTokens(value: unknown): number {
  try {
    return estimateTextTokens(JSON.stringify(value) ?? "");
  } catch {
    return estimateTextTokens(String(value));
  }
}

export function estimateLLMMessagesTokens(messages: ReadonlyArray<LLMMessage>): number {
  return messages.reduce((total, message) => total + estimateTextTokens(message.content), 0);
}

type PiMessageContent = PiContext["messages"][number]["content"];

function estimatePiContentTokens(content: PiMessageContent): number {
  if (typeof content === "string") return estimateTextTokens(content);
  let total = 0;
  for (const block of content) {
    if (block.type === "text") {
      total += estimateTextTokens(typeof block.text === "string" ? block.text : "");
      continue;
    }
    if (block.type === "thinking") {
      total += estimateTextTokens(typeof block.thinking === "string" ? block.thinking : "");
      continue;
    }
    if (block.type === "toolCall") {
      total += estimateTextTokens(typeof block.name === "string" ? block.name : "");
      total += estimateTextTokens(typeof block.id === "string" ? block.id : "");
      total += estimateJsonTokens(block.arguments);
      continue;
    }
    if (block.type === "image") {
      total += estimateTextTokens(typeof block.mimeType === "string" ? block.mimeType : "");
      total += estimateTextTokens(typeof block.data === "string" ? block.data : "");
      continue;
    }
    total += estimateJsonTokens(block);
  }
  return total;
}

export function estimatePiContextTokens(context: PiContext): number {
  let total = estimateTextTokens(context.systemPrompt ?? "") + estimateTextTokens(getCurrentSystemPrompt(context.messages));
  for (const message of context.messages) {
    if (message.role === "system") continue;
    total += estimateTextTokens(message.role);
    if (message.role === "assistant") {
      total += estimatePiContentTokens(message.content);
      total += estimateTextTokens(message.model ?? "");
      total += estimateTextTokens(message.provider ?? "");
      total += estimateTextTokens(message.api ?? "");
      continue;
    }
    if (message.role === "toolResult") {
      total += estimateTextTokens(message.toolCallId);
      total += estimateTextTokens(message.toolName);
      total += estimatePiContentTokens(message.content);
      continue;
    }
    total += estimatePiContentTokens(message.content);
  }
  if (context.tools && context.tools.length > 0) {
    total += estimateJsonTokens(context.tools);
  }
  const declaredTools = getCurrentTools(context.messages);
  if (declaredTools.length > 0) total += estimateJsonTokens(declaredTools);
  return total;
}

export function assertWithinContextWindow(params: {
  readonly piModel: PiModel<PiApi>;
  readonly model: string;
  readonly estimatedInputTokens: number;
  readonly reservedOutputTokens: number;
}): void {
  const contextWindow = params.piModel.contextWindow;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return;
  if (params.estimatedInputTokens + params.reservedOutputTokens <= contextWindow) return;
  throw new ContextWindowExceededError({
    estimatedInputTokens: params.estimatedInputTokens,
    reservedOutputTokens: params.reservedOutputTokens,
    contextWindow,
    model: params.model,
  });
}

// === Error Wrapping ===

/**
 * 从上游错误里抽出服务端到底说了什么。
 *
 * 服务端的 400 一句话就说清了原因（"Invalid max_tokens value, the valid range
 * is [1, 393216]"），而我们原来只按 `err.error` / `err.body` 两种结构取，取不到
 * 就整个丢掉，只留三条**猜测**。用户照着猜测查了半天模型名和 temperature，
 * 真实原因一直在被丢掉的那段字符串里。
 *
 * 所以按常见结构逐层找，最后兜底用错误自身的 message —— HTTP 客户端通常已经把
 * 服务端那句话拼进去了。宁可多打印一行原文，也不要只给猜测。
 */
function upstreamDetail(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const seen = new Set<unknown>();
  const pick = (node: unknown, depth: number): string => {
    if (!node || typeof node !== "object" || depth > 4 || seen.has(node)) return "";
    seen.add(node);
    const n = node as Record<string, unknown>;
    const message = typeof n.message === "string" ? n.message : "";
    const reason = typeof n.reason === "string" ? n.reason : "";
    const type = typeof n.type === "string" ? n.type : "";
    if (message) return type ? `${type}: ${message}` : message;
    if (reason) return reason;
    for (const key of ["error", "body", "response", "data"]) {
      const found = pick(n[key], depth + 1);
      if (found) return found;
    }
    return "";
  };
  const detail = pick(error, 0);
  if (detail) return detail;
  // 兜底：原始 message 往往已经带着服务端原话，丢掉它才是最亏的。
  const raw = (error as { message?: unknown }).message;
  return typeof raw === "string" ? raw : "";
}

/**
 * 取 HTTP 状态码。
 *
 * 优先读客户端给的结构化字段；没有再从文本里找 —— 但必须是**独立的**状态码，
 * 不能是 "24000" 里的 "400" 这种数字片段（实测就是这么把本地错误误判成
 * HTTP 400 的）。
 */
function httpStatusOf(error: unknown, msg: string): number | undefined {
  if (error && typeof error === "object") {
    const e = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
    for (const candidate of [e.status, e.statusCode, e.response?.status]) {
      if (typeof candidate === "number" && candidate >= 100 && candidate <= 599) return candidate;
    }
  }
  // 文本兜底：前后不能挨着别的数字，避免 "24000"/"1400ms" 这类误命中。
  const found = /(?<!\d)([1-5]\d{2})(?!\d)/.exec(msg);
  const code = found ? Number(found[1]) : undefined;
  return code !== undefined && code >= 100 && code <= 599 ? code : undefined;
}

function wrapLLMError(error: unknown, context?: { readonly baseUrl?: string; readonly model?: string; readonly service?: string }): Error {
  const msg = String(error);
  const ctxLine = context
    ? `\n  (baseUrl: ${context.baseUrl}, model: ${context.model})`
    : "";

  /**
   * 本地抛的错原样放行 —— 它们根本没发出过请求，套上「API 返回 xxx」只会误导。
   *
   * 实测：上下文守卫说的是「输入 167443 + 预留输出 24000 超过窗口 128000」，
   * 却被包成「API 返回 400（请求参数错误）」，并建议去查模型名和 temperature。
   * 照着查了半天，那个模型明明是存在的 —— 真正该做的是把这一步的输入切小。
   */
  if (error instanceof ContextWindowExceededError || error instanceof LLMOutputSinkError || error instanceof ModelRequestRejectedError) return error;
  if (error instanceof LLMConnectionError || error instanceof PartialResponseError || error instanceof EmptyLLMResponseError) return error;

  /**
   * 状态码要按状态码的样子匹配。
   *
   * 原来是 `msg.includes("400")`，而上面那条守卫消息里的 "24000" 正好含 "400"
   * —— 一条本地错误就这样被判成了 HTTP 400。任何带 4xx/5xx 数字片段的文本
   * （token 数、时间戳、字节数）都会踩中同一个坑。
   */
  const status = httpStatusOf(error, msg);
  const known = describeModelError(error);
  // 账单类错误（月额度/余额/Key 状态）只抽取 code 供重试判定，文案原样透出上游原文——
  // 用户有权看到"monthly usage limit exceeded"原话，而不是被替换后的短语。
  if (known) return Object.assign(new Error(upstreamDetail(error) || String(error), { cause: error }), { code: known.code, status });

  if (status === 400) {
    // Pi can report the relay's JSON body as "400: {...}". Use its message verbatim.
    const detail = upstreamDetail(error).replace(/^400(?::\s*|\s+|$)/, "");
    let message = detail;
    try {
      const body = JSON.parse(detail) as { message?: string; error?: string | { message?: string } };
      const upstreamMessage = typeof body?.error === "string" ? body.error : body?.error?.message ?? body?.message;
      if (typeof upstreamMessage === "string") message = upstreamMessage;
    } catch { /* Plain-text errors are already the upstream message. */ }
    return new ModelRequestRejectedError(
      message ? `400 ${message}` : "400",
      { cause: error },
    );
  }
  if (status === 401 || status === 403 || status === 429) {
    const detail = upstreamDetail(error);
    return new Error(relayModelError(status, JSON.stringify({ message: detail })).message, { cause: error });
  }
  // fetch failed 经常只在 cause.code 中保留真正原因；不能据此判定URL错误。
  const transportText = collectErrorText(error);
  const transportCode = /\b(?:UND_ERR_[A-Z_]+|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE)\b/.exec(transportText)?.[0];
  if (/terminated|UND_ERR_SOCKET|ECONNRESET|EPIPE|socket hang up|other side closed/i.test(transportText)) {
    return new LLMConnectionError(
      `API 连接被中断（${transportCode ?? "STREAM_CLOSED"}）。可能发生在连接建立或响应传输期间；仅凭此错误不能区分本地网络、代理或上游服务。${ctxLine}`,
      { cause: error },
    );
  }
  if (
    /Connection error|ECONNREFUSED|ENOTFOUND|fetch failed|ETIMEDOUT|EAI_AGAIN|UND_ERR_.*TIMEOUT|stream idle timeout/i.test(transportText)
  ) {
    return new LLMConnectionError(
      `无法连接到 API 服务或等待响应超时（${transportCode ?? (/timeout/i.test(transportText) ? "TRANSPORT_TIMEOUT" : "FETCH_FAILED")}）。该错误不能证明 baseUrl 配置错误，需要结合网络、代理和上游状态排查。${ctxLine}`,
      { cause: error },
    );
  }
  // R4 Bug 2: 5xx "status code (no body)" — 尝试从 OpenAI SDK APIError 里抽 body 给用户看具体原因
  // （如 PPIO 的 {"code":500,"reason":"MODEL_NOT_AVAILABLE","message":"model not available"}）
  if (msg.includes("status code") && msg.includes("no body")) {
    let detail = "";
    if (error && typeof error === "object") {
      const err = error as { error?: unknown; body?: unknown; message?: string };
      const bodyLike = err.error ?? err.body;
      if (bodyLike && typeof bodyLike === "object") {
        const b = bodyLike as { reason?: string; message?: string; code?: number | string };
        if (b.reason) detail = `${b.reason}${b.message ? `: ${b.message}` : ""}`;
        else if (b.message) detail = b.message;
      }
    }
    return new Error(
      `API 返回 5xx（上游服务异常）。${detail ? `上游详情：${detail}。` : ""}\n` +
      `可能原因：\n` +
      `  1. 模型在 /models 列表但 inference 未上架（如 PPIO 返回 MODEL_NOT_AVAILABLE）\n` +
      `  2. 服务端临时故障，稍后重试\n` +
      `  3. 当前 apikey 无权限调用该模型${ctxLine}`,
    );
  }
  return error instanceof Error ? error : new Error(msg);
}

function collectErrorText(error: unknown, depth = 0): string {
  if (depth > 4 || error === null || error === undefined) return "";
  const parts = [String(error)];
  if (error instanceof Error) {
    parts.push(error.name, error.message);
    const code = (error as Error & { code?: unknown }).code;
    if (typeof code === "string") parts.push(code);
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause) parts.push(collectErrorText(cause, depth + 1));
  } else if (typeof error === "object") {
    const err = error as { code?: unknown; cause?: unknown; message?: unknown; name?: unknown };
    if (err.name) parts.push(String(err.name));
    if (err.message) parts.push(String(err.message));
    if (err.code) parts.push(String(err.code));
    if (err.cause) parts.push(collectErrorText(err.cause, depth + 1));
  }
  return parts.join("\n");
}

export function isTransientLLMTransportError(error: unknown): boolean {
  const text = collectErrorText(error).toLowerCase();
  return [
    "terminated",
    "UND_ERR_SOCKET",
    "ECONNRESET",
    "ETIMEDOUT",
    "EPIPE",
    "socket hang up",
    "other side closed",
    "network socket disconnected",
    "connection error",
    "connection closed",
    "fetch failed",
    "EAI_AGAIN",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT",
    "stream idle timeout",
  ].some((needle) => text.includes(needle.toLowerCase()));
}

/**
 * Transient *HTTP-level* upstream failures worth retrying: 429 (rate limit),
 * 502/503/504 (gateway / temporarily unavailable / overloaded). These are the
 * aggregator blips that previously aborted whole architect/writer/short runs
 * because only transport-level errors were retried.
 *
 * Deliberately does NOT match a bare 500 / "MODEL_NOT_AVAILABLE": on providers
 * like PPIO a 500 means the model isn't on inference at all — retrying is futile
 * and just delays the real error.
 */
export function isTransientLLMHttpError(error: unknown): boolean {
  const text = collectErrorText(error).toLowerCase();
  if (text.includes("model_not_available") || text.includes("model not available")) {
    return false;
  }
  const statusHit = /\b(429|502|503|504)\b/.test(text);
  const phraseHit = [
    "temporarily unavailable",
    "service unavailable",
    "bad gateway",
    "gateway timeout",
    "too many requests",
    "rate limit",
    "overloaded",
    "please retry",
    "try again later",
  ].some((needle) => text.includes(needle));
  return statusHit || phraseHit;
}

export function isRetryableLLMError(error: unknown): boolean {
  if (error instanceof LLMOutputSinkError) return false;
  if (describeModelError(error)) return false;
  // PartialResponseError = 流在生成中途被掐断（网关切长连接等）。重试会完整
  // 重新生成一次，比把半截内容当成功交付（截断的章节/设定文件）要正确。
  // EmptyLLMResponseError = 请求完成但正文为空（思考吃光输出 / JSON 模式偶发空 content），
  // 没有向调用方吐过正文，整体重试安全。两者先于文案判断：断流原因里的 malformed 等词不代表请求有错。
  if (error instanceof PartialResponseError || error instanceof EmptyLLMResponseError) return true;
  // Same fatal vocabulary as the run/workflow layers (quota, disabled group/key, 4xx, schema).
  if (classifyWorkflowError(collectErrorText(error)) === "fatal") return false;
  return isTransientLLMTransportError(error) || isTransientLLMHttpError(error);
}

/**
 * 流式调用（已向界面推送文字）只允许重试「还没吐出任何文字」的失败：
 * 空正文，或请求阶段就被拒的 429/502/503/504（HTTP 状态在流开始前返回）。
 * 流中途断开（PartialResponseError）已经吐过字，重试会重复，不在此列。
 */
function isRetryableBeforeAnyText(error: unknown): boolean {
  if (error instanceof EmptyLLMResponseError) return true;
  if (error instanceof PartialResponseError) return false;
  return isTransientLLMHttpError(error);
}

async function withTransientLLMRetry<T>(
  run: () => Promise<T>,
  options?: { readonly enabled?: boolean; readonly onlyEmpty?: boolean; readonly signal?: AbortSignal },
): Promise<T> {
  const scope = currentLlmCallScope();
  const enabled = (options?.enabled ?? true) && !scope.workflowId && !scope.retryOwner;
  let lastError: unknown;
  for (let attempt = 0; attempt <= PROVIDER_TRANSIENT_RETRY_COUNT; attempt++) {
    options?.signal?.throwIfAborted();
    const hint = { ms: 0 };
    try {
      return await retryHintStore.run(hint, run);
    } catch (error) {
      lastError = error;
      if (
        !enabled
        || attempt >= PROVIDER_TRANSIENT_RETRY_COUNT
        || !isRetryableLLMError(error)
        || (options?.onlyEmpty && !isRetryableBeforeAnyText(error))
      ) {
        throw error;
      }
      // Back off before retrying — immediate re-fire on a 429/503 just makes it
      // worse. Rate limits get a longer wait (~3s, ~6s) than other blips (~0.8s, ~1.6s).
      // 响应头带 Retry-After 时以服务端要求为准（取两者较大值）；错误文案里内联的
      // retry-after 数字作为兜底（部分网关不透传头、只在 body 里给）。
      const rateLimited = /\b429\b|too many requests|rate limit/i.test(collectErrorText(error));
      const fixedDelayMs = (rateLimited ? 3000 : 800) * (attempt + 1);
      const hintMs = Math.max(hint.ms, retryAfterFromErrorText(collectErrorText(error)));
      await abortableDelay(Math.max(fixedDelayMs, hintMs), options?.signal);
    }
  }
  throw lastError;
}

function shouldUseNativeCustomTransport(client: LLMClient): boolean {
  // 能力表声明「一律走原生 OpenAI 兼容传输」的服务（MiniMax、kkaiapi 等）。
  if (client.provider === "openai" && resolveRequestCapabilities({ service: client.service, model: "", baseUrl: client._piModel?.baseUrl }).capabilities.nativeTransport) {
    return true;
  }
  if (client.service === "custom") {
    if (
      client.configSource === "studio"
      && (client.provider === "openai" || client.provider === "anthropic")
    ) {
      return true;
    }
    return client.provider === "openai" && shouldUseNativeLocalOpenAICompatibleTransport(client);
  }
  return client.service === "ollama"
    && client.provider === "openai"
    && shouldUseNativeLocalOpenAICompatibleTransport(client);
}

function shouldUseNativeLocalOpenAICompatibleTransport(client: LLMClient): boolean {
  return !client._apiKey
    && isApiKeyOptionalForEndpoint({
      provider: client.provider,
      baseUrl: client._piModel?.baseUrl,
    });
}

function buildCustomHeaders(client: LLMClient): Record<string, string> {
  const apiKey = sanitizeHeaderApiKey(client._apiKey);
  return sanitizeHttpHeaders({
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(client._piModel?.headers ?? {}),
  }) ?? { "Content-Type": "application/json" };
}

function withRequestIdHeader(
  client: LLMClient,
  headers: Record<string, string>,
  requestId: string | undefined,
): Record<string, string> {
  if (!client.idempotencyHeader || !requestId) return headers;
  if (!isValidHeaderName(client.idempotencyHeader)) {
    throw new Error(`Invalid LLM idempotency header name ${JSON.stringify(client.idempotencyHeader)}.`);
  }
  if (!isByteString(requestId)) {
    throw new Error("LLM request id must contain only HTTP header ByteString characters.");
  }
  return { ...headers, [client.idempotencyHeader]: requestId };
}

/** 该家每次都要带的请求参数（如 MiniMax 的 reasoning_split），查能力表 model-capabilities。 */
function defaultOpenAIChatExtra(client: LLMClient, model: string): Record<string, unknown> {
  return { ...(resolveRequestCapabilities({ service: client.service, model, baseUrl: client._piModel?.baseUrl }).capabilities.alwaysPatch ?? {}) };
}

function sanitizeHeaderApiKey(apiKey: string | undefined): string {
  const trimmed = apiKey?.trim() ?? "";
  if (!trimmed) return "";
  if (!/^[\x20-\x7e]+$/.test(trimmed)) {
    throw new Error("API Key contains non-ASCII characters; please remove any pasted Chinese notes or whitespace.");
  }
  return trimmed;
}

function joinSystemPrompt(messages: ReadonlyArray<LLMMessage>): string | undefined {
  const systemParts = messages
    .filter((message) => message.role === "system" && message.content.trim().length > 0)
    .map((message) => message.content.trim());
  return systemParts.length > 0 ? systemParts.join("\n\n") : undefined;
}

function buildChatMessages(messages: ReadonlyArray<LLMMessage>): Array<{ role: string; content: string }> {
  return messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role,
      content: message.content,
    }));
}

function buildAnthropicMessages(messages: ReadonlyArray<LLMMessage>): Array<{ role: "user" | "assistant"; content: string }> {
  return messages
    .filter((message): message is Readonly<LLMMessage> & { role: "user" | "assistant" } => message.role === "user" || message.role === "assistant")
    .map((message) => ({
      role: message.role,
      content: message.content,
    }));
}

function buildResponsesInput(messages: ReadonlyArray<LLMMessage>): Array<{ role: string; content: Array<{ type: "input_text"; text: string }> }> {
  return messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role,
      content: [{ type: "input_text", text: message.content }],
    }));
}

function hasSystemMessages(messages: ReadonlyArray<LLMMessage>): boolean {
  return messages.some((message) => message.role === "system" && message.content.trim().length > 0);
}

function foldSystemMessagesIntoFirstUser(messages: ReadonlyArray<LLMMessage>): LLMMessage[] {
  const system = joinSystemPrompt(messages);
  const nonSystemMessages = messages.filter((message) => message.role !== "system");
  if (!system) return [...nonSystemMessages];

  const firstUserIndex = nonSystemMessages.findIndex((message) => message.role === "user");
  const prefix = `System instructions:\n${system}\n\nUser request:\n`;
  if (firstUserIndex < 0) {
    return [{ role: "user", content: `System instructions:\n${system}` }, ...nonSystemMessages];
  }

  return nonSystemMessages.map((message, index) => index === firstUserIndex
    ? { ...message, content: `${prefix}${message.content}` }
    : message);
}

function isSystemRoleUnsupportedErrorText(text: string): boolean {
  const normalized = text.toLowerCase();
  const mentionsSystemRole = normalized.includes("system") && normalized.includes("role");
  if (!mentionsSystemRole) return false;
  return normalized.includes("unsupported")
    || normalized.includes("not support")
    || normalized.includes("does not support")
    || normalized.includes("invalid")
    || normalized.includes("不支持")
    || normalized.includes("不允许");
}

async function readErrorResponse(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  noteLlmErrorResponse(res.status, text, parseRetryAfterMs(res.headers));
  const known = describeModelError(text);
  if (known) return `${res.status} ${text}`;
  try {
    const json = JSON.parse(text) as { error?: { message?: string } | string; detail?: string };
    if (typeof json.error === "string" && json.error) return `${res.status} ${json.error}`;
    if (json.error && typeof json.error === "object" && typeof json.error.message === "string") {
      return `${res.status} ${json.error.message}`;
    }
    if (typeof json.detail === "string" && json.detail) return `${res.status} ${json.detail}`;
  } catch {
    // fall through
  }
  return `${res.status} ${text || res.statusText}`.trim();
}

type ParsedSseEvent = {
  readonly event?: string;
  readonly data?: string;
};

function parseSseEvents(buffer: string): { readonly events: ParsedSseEvent[]; readonly rest: string } {
  const chunks = buffer.split(/\n\n/);
  const rest = chunks.pop() ?? "";
  const events: ParsedSseEvent[] = [];

  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    let eventName: string | undefined;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
    if (eventName || dataLines.length > 0) {
      events.push({
        ...(eventName ? { event: eventName } : {}),
        ...(dataLines.length > 0 ? { data: dataLines.join("\n") } : {}),
      });
    }
  }

  return { events, rest };
}

function extractOpenAITextPart(value: any, allowedType?: string): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .filter((item) => allowedType === undefined || item?.type === undefined || item.type === allowedType)
      .map((item) => typeof item?.text === "string" ? item.text : typeof item?.content === "string" ? item.content : "")
      .join("");
  }
  return "";
}

function extractChatContent(json: any): string {
  const message = json?.choices?.[0]?.message;
  return extractOpenAITextPart(message?.content, "text");
}

function extractChatDeltaContent(json: any): string {
  return extractOpenAITextPart(json?.choices?.[0]?.delta?.content, "text");
}

function extractChatDeltaReasoningContent(json: any): string {
  const delta = json?.choices?.[0]?.delta;
  // MiniMax reasoning_split 模式下流式 thinking 走 delta.reasoning_details
  //（[{ text: "..." }] 数组）；其它服务走 delta.reasoning_content。
  return extractOpenAITextPart(delta?.reasoning_content)
    || extractOpenAITextPart(delta?.reasoning_details);
}

function extractResponsesFinishReason(json: any): string | undefined {
  if (json?.status === "completed") return "completed";
  if (json?.status !== "incomplete") return undefined;
  const reason = json.incomplete_details?.reason;
  return reason === "max_output_tokens" ? "length" : reason ?? "incomplete";
}

function extractResponsesContent(json: any): string {
  const output = Array.isArray(json?.output) ? json.output : [];
  return output
    .filter((item: any) => item?.type === "message" && (item.role === undefined || item.role === "assistant"))
    .flatMap((item: any) => Array.isArray(item?.content) ? item.content : [])
    .filter((part: any) => part?.type === "output_text" || part?.type === "text")
    .map((part: any) => {
      if (typeof part?.text === "string") return part.text;
      if (typeof part?.content === "string") return part.content;
      if (typeof part?.output_text === "string") return part.output_text;
      return "";
    })
    .join("");
}

function extractAnthropicContent(json: any): string {
  const content = Array.isArray(json?.content) ? json.content : [];
  return content
    .filter((part: any) => part?.type === "text")
    .map((part: any) => typeof part?.text === "string" ? part.text : "")
    .join("");
}

/**
 * 三条传输实现（custom-anthropic / custom-openai / pi-ai）共用的已归一化调用参数。
 *
 * 原本三处各写一份完全相同的内联字面量类型，新增字段（如 responseFormat）时极易
 * 漏改其中一处；收敛为一个命名类型后，传输层签名永远同步。
 */
interface ResolvedChatOptions {
  readonly temperature: number;
  readonly maxTokens?: number;
  readonly extra: Record<string, unknown>;
  readonly requestId?: string;
  /** 见 chatCompletion 的 options.responseFormat；未设置时不写入请求体。 */
  readonly responseFormat?: { readonly type: "json_object" };
  /** DeepSeek 家族显式关思考（pi-ai 传输经 onPayload 写 `thinking: disabled`）。 */
  readonly disableThinking?: boolean;
  /** 能力表给出的本次开启或关闭思考请求参数。 */
  readonly thinkingPatch?: Readonly<Record<string, unknown>>;
}

async function chatCompletionViaCustomAnthropicCompatible(
  client: LLMClient,
  model: string,
  messages: ReadonlyArray<LLMMessage>,
  resolved: ResolvedChatOptions,
  onStreamProgress?: OnStreamProgress,
  onTextDelta?: (text: string) => unknown,
  signal?: AbortSignal,
): Promise<LLMResponse> {
  const baseUrl = client._piModel?.baseUrl ?? "";
  const errorCtx = { baseUrl, model, service: client.service };
  const extra = thinkingPayload(stripReservedKeys(resolved.extra), "anthropic-messages");
  const compat = client._piModel?.compat;
  const { capabilities } = resolveRequestCapabilities({
    service: client.service,
    model,
    baseUrl,
    thinkingFormat: compat && "thinkingFormat" in compat ? compat.thinkingFormat : undefined,
    api: "anthropic-messages",
  });
  const anthropicMessages = buildAnthropicMessages(messages);
  if (capabilities.supportsPromptCaching && anthropicMessages.length >= 2) {
    const target = anthropicMessages[anthropicMessages.length - 2] as { content?: unknown };
    if (typeof target.content === "string" && target.content) {
      target.content = [{ type: "text", text: target.content, cache_control: { type: "ephemeral" } }];
    } else if (Array.isArray(target.content)) {
      for (let i = target.content.length - 1; i >= 0; i -= 1) {
        const block = target.content[i] as Record<string, unknown> | undefined;
        if (block && block.type !== "thinking" && block.type !== "redacted_thinking") {
          block.cache_control = { type: "ephemeral" };
          break;
        }
      }
    }
  }
  const payload: Record<string, unknown> = {
    model,
    messages: anthropicMessages,
    stream: client.stream,
    // Anthropic 协议必填；沿用模型能力值，不添加任务预算。
    max_tokens: resolved.maxTokens ?? (resolvePiModel(client, model).outputLimitKnown === false ? undefined : resolvePiModel(client, model).maxTokens),
    temperature: resolved.temperature,
    ...extra,
  };
  const system = joinSystemPrompt(messages);
  if (system) {
    // 缓存断点打在**稳定的 system 末尾**：顶层自动 cache_control 会把断点落在每次都变的
    // user 末尾，单发调用永远读不到、却每次付 1.25× 写入费。system 不足最小缓存长度时服务端自动忽略。
    payload.system = capabilities.supportsPromptCaching
      ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }]
      : system;
  }

  assertRequiredModelParameters(payload, { api: "anthropic-messages", id: model, baseUrl });
  const apiKey = sanitizeHeaderApiKey(client._apiKey);
  const response = await fetchWithProxy(`${baseUrl.replace(/\/$/, "")}/messages`, {
    method: "POST",
    headers: withRequestIdHeader(client, sanitizeHttpHeaders({
      "User-Agent": SKOOB_USER_AGENT,
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...(client._piModel?.headers ?? {}),
    }) ?? { "Content-Type": "application/json" }, resolved.requestId),
    body: JSON.stringify(payload),
    signal,
  }, client.proxyUrl);
  await captureGatewayRequestId(response.headers);
  captureRetryAfterHint(response.headers);

  if (!response.ok) {
    throw wrapLLMError(providerResponseError(await readErrorResponse(response), undefined, response.status), errorCtx);
  }

  if (!client.stream) {
    const json = await response.json() as any;
    const content = stripLeadingThinkBlock(extractAnthropicContent(json));
    if (!content) {
      throw wrapLLMError(new EmptyLLMResponseError("LLM returned empty response"), errorCtx);
    }
    return {
      content,
      usageReported: reportedTokenCount(json?.usage?.input_tokens) && reportedTokenCount(json?.usage?.output_tokens),
      usage: nativeUsage(client, model, {
        promptTokens: json?.usage?.input_tokens ?? 0,
        completionTokens: json?.usage?.output_tokens ?? 0,
        cacheReadTokens: json?.usage?.cache_read_input_tokens ?? 0,
        cacheWriteTokens: json?.usage?.cache_creation_input_tokens ?? 0,
        promptIncludesCacheTokens: false,
      }),
    };
  }

  const reader = response.body?.getReader();
  if (!reader) throw wrapLLMError(new Error("Streaming body unavailable"), errorCtx);
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let usage = { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let reportedInput = false;
  let reportedOutput = false;
  let sawMessageStop = false;
  let finishReason: string | undefined;
  const monitor = createStreamMonitor(onStreamProgress);
  const answerStream = createAnswerStream(monitor, onTextDelta);

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSseEvents(buffer);
      buffer = parsed.rest;
      for (const event of parsed.events) {
        if (!event.data) continue;
        const json = JSON.parse(event.data);
        if (json.type === "message_start" && json.message?.usage) {
          reportedInput ||= reportedTokenCount(json.message.usage.input_tokens);
          usage.promptTokens = json.message.usage.input_tokens ?? usage.promptTokens;
          usage.cacheReadTokens = json.message.usage.cache_read_input_tokens ?? usage.cacheReadTokens;
          usage.cacheWriteTokens = json.message.usage.cache_creation_input_tokens ?? usage.cacheWriteTokens;
        }
        if (json.type === "content_block_delta" && json.delta?.type === "text_delta" && typeof json.delta.text === "string") {
          content += await answerStream.push(json.delta.text);
        }
        if (json.type === "content_block_delta" && json.delta?.type === "thinking_delta" && typeof json.delta.thinking === "string") {
          monitor.onReasoning(json.delta.thinking);
        }
        if (json.type === "message_delta" && json.usage) {
          reportedOutput ||= reportedTokenCount(json.usage.output_tokens);
          usage.completionTokens = json.usage.output_tokens ?? usage.completionTokens;
        }
        if (json.type === "message_delta" && typeof json.delta?.stop_reason === "string") finishReason = json.delta.stop_reason;
        if (json.type === "message_stop") {
          sawMessageStop = true;
        }
      }
    }
  } finally {
    content += await answerStream.flush();
    monitor.stop();
  }

  if (!content) {
    throw wrapLLMError(new EmptyLLMResponseError("LLM returned empty response from stream"), errorCtx);
  }
  if (!sawMessageStop) {
    // Anthropic 协议的正常结束必须有 message_stop；没有就是流被中途掐断
    throw new PartialResponseError(content, new Error("stream closed without message_stop"));
  }
  return { content, finishReason, usageReported: reportedInput && reportedOutput, usage: nativeUsage(client, model, { ...usage, promptIncludesCacheTokens: false }) };
}

export function responsesThinkingPayload(payload: Record<string, unknown>, explicitPolicy: Readonly<Record<string, unknown>> = payload): Record<string, unknown> {
  const type = payload.thinking && typeof payload.thinking === "object"
    ? (payload.thinking as { type?: unknown }).type : undefined;
  if (type !== "disabled" && type !== "enabled" && payload.reasoning_effort === undefined) return payload;
  const reasoning = payload.reasoning && typeof payload.reasoning === "object"
    ? payload.reasoning as Record<string, unknown> : {};
  const explicitReasoning = explicitPolicy.reasoning && typeof explicitPolicy.reasoning === "object"
    ? explicitPolicy.reasoning as Record<string, unknown> : {};
  const explicitEffort = explicitPolicy.reasoning_effort ?? explicitReasoning.effort;
  const effort = type === "disabled" ? "none"
    : explicitEffort ?? payload.reasoning_effort
      ?? (type === "enabled" && reasoning.effort === "none" ? undefined : reasoning.effort);
  const { thinking: _thinking, reasoning_effort: _effort, ...rest } = payload;
  const { effort: _defaultEffort, ...reasoningFields } = reasoning;
  return { ...rest, reasoning: { ...reasoningFields, ...(effort === undefined ? {} : { effort }) } };
}

/** Translate only protocol fields; retain explicit depth and budget parameters. */
export function thinkingPayload(payload: Record<string, unknown>, api: string,
  explicitPolicy: Readonly<Record<string, unknown>> = payload): Record<string, unknown> {
  if (api.endsWith("-responses")) return responsesThinkingPayload(payload, explicitPolicy);
  if (api !== "anthropic-messages" || payload.reasoning_effort === undefined) return payload;
  const { reasoning_effort: effort, ...rest } = payload;
  return { ...rest, output_config: { ...payload.output_config as Record<string, unknown> | undefined, effort } };
}

/** Original Anthropic requires these fields; compatible providers keep their own protocol contract. */
export function assertRequiredModelParameters(payload: Record<string, unknown>, model: { api: string; baseUrl: string; id: string }): void {
  if (model.api !== "anthropic-messages") return;
  let hostname: string;
  try { hostname = new URL(model.baseUrl).hostname; } catch { return; }
  if (hostname !== "api.anthropic.com") return;
  const missing: string[] = [];
  if (payload.max_tokens === undefined || payload.max_tokens === null) missing.push("max_tokens");
  const thinking = payload.thinking as { type?: unknown; budget_tokens?: unknown } | undefined;
  if (thinking?.type === "enabled" && (thinking.budget_tokens === undefined || thinking.budget_tokens === null)) missing.push("thinking.budget_tokens");
  if (missing.length) throw new Error(`MODEL_CONFIGURATION_MISSING: ${model.id} requires ${missing.join(", ")}; configure explicit model parameters or verified model metadata.`);
}

async function chatCompletionViaCustomOpenAICompatible(
  client: LLMClient,
  model: string,
  messages: ReadonlyArray<LLMMessage>,
  resolved: ResolvedChatOptions,
  onStreamProgress?: OnStreamProgress,
  onTextDelta?: (text: string) => unknown,
  signal?: AbortSignal,
  allowSystemRoleFallback = true,
): Promise<LLMResponse> {
  if (client.provider === "anthropic") {
    return chatCompletionViaCustomAnthropicCompatible(client, model, messages, resolved, onStreamProgress, onTextDelta, signal);
  }
  const baseUrl = client._piModel?.baseUrl ?? "";
  const headers = withRequestIdHeader(client, buildCustomHeaders(client), resolved.requestId);
  const errorCtx = { baseUrl, model, service: client.service };
  const extra = stripReservedKeys(resolved.extra);

  if (client.apiFormat === "responses") {
    const { capabilities: responsesCapabilities } = resolveRequestCapabilities({
      service: client.service, model, baseUrl, api: "openai-responses",
    });
    const payload: Record<string, unknown> = {
      model,
      input: buildResponsesInput(messages),
      stream: client.stream,
      store: false,
      ...(resolved.maxTokens !== undefined ? { max_output_tokens: resolved.maxTokens } : {}),
      temperature: resolved.temperature,
      ...(resolved.responseFormat ? { text: { format: resolved.responseFormat } } : {}),
      ...(responsesCapabilities.supportsPromptCaching
        ? { prompt_cache_options: { mode: "implicit", ttl: "30m" } } : {}),
      ...responsesThinkingPayload(extra),
    };
    const instructions = joinSystemPrompt(messages);
    if (instructions) payload.instructions = instructions;

    const response = await fetchWithProxy(`${baseUrl.replace(/\/$/, "")}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal,
    }, client.proxyUrl);
    await captureGatewayRequestId(response.headers);
  captureRetryAfterHint(response.headers);
    if (!response.ok) {
      throw wrapLLMError(providerResponseError(await readErrorResponse(response), undefined, response.status), errorCtx);
    }

    if (!client.stream) {
      const json = await response.json() as any;
      const content = stripLeadingThinkBlock(extractResponsesContent(json));
      if (!content) {
        throw wrapLLMError(new EmptyLLMResponseError("LLM returned empty response"), errorCtx);
      }
      return {
        content,
        finishReason: extractResponsesFinishReason(json),
        usageReported: reportedTokenCount(json?.usage?.input_tokens) && reportedTokenCount(json?.usage?.output_tokens),
        usage: nativeUsage(client, model, {
          promptTokens: json?.usage?.input_tokens ?? 0,
          completionTokens: json?.usage?.output_tokens ?? 0,
          cacheReadTokens: json?.usage?.input_tokens_details?.cached_tokens ?? 0,
          reasoningTokens: json?.usage?.output_tokens_details?.reasoning_tokens,
          totalTokens: json?.usage?.total_tokens ?? 0,
        }),
      };
    }

    const reader = response.body?.getReader();
    if (!reader) throw wrapLLMError(new Error("Streaming body unavailable"), errorCtx);
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let usage = { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, reasoningTokens: undefined as number | undefined, totalTokens: 0 };
    let usageReported = false;
    let sawResponseTerminal = false;
    let finishReason: string | undefined;
    const monitor = createStreamMonitor(onStreamProgress);
    const answerStream = createAnswerStream(monitor, onTextDelta);

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseEvents(buffer);
        buffer = parsed.rest;
        for (const event of parsed.events) {
          if (!event.data) continue;
          const json = JSON.parse(event.data);
          if (json.type === "response.output_text.delta" && typeof json.delta === "string") {
            content += await answerStream.push(json.delta);
          }
          if ((json.type === "response.reasoning_text.delta" || json.type === "response.reasoning_summary_text.delta")
            && typeof json.delta === "string") {
            monitor.onReasoning(json.delta);
          }
          if (json.type === "response.completed" || json.type === "response.incomplete") {
            sawResponseTerminal = true;
            finishReason = extractResponsesFinishReason({ ...json.response, status: json.type === "response.incomplete" ? "incomplete" : json.response?.status });
            usageReported = reportedTokenCount(json.response?.usage?.input_tokens) && reportedTokenCount(json.response?.usage?.output_tokens);
            usage = {
              promptTokens: json.response?.usage?.input_tokens ?? 0,
              completionTokens: json.response?.usage?.output_tokens ?? 0,
              cacheReadTokens: json.response?.usage?.input_tokens_details?.cached_tokens ?? 0,
              reasoningTokens: json.response?.usage?.output_tokens_details?.reasoning_tokens,
              totalTokens: json.response?.usage?.total_tokens ?? 0,
            };
            if (!content) {
              const completed = extractResponsesContent(json.response);
              if (completed) content = await answerStream.complete(completed);
            }
          }
        }
      }
    } finally {
      content += await answerStream.flush();
      monitor.stop();
    }

    if (!content) {
      throw wrapLLMError(new EmptyLLMResponseError("LLM returned empty response from stream"), errorCtx);
    }
    if (!sawResponseTerminal) {
      // Responses 协议的正常结束必须有 response.completed/incomplete 终止事件
      throw new PartialResponseError(content, new Error("stream closed without response.completed"));
    }
    return { content, finishReason, usageReported, usage: nativeUsage(client, model, usage) };
  }

  const { capabilities: oaiCapabilities } = resolveRequestCapabilities({
    service: client.service, model, baseUrl, api: "openai-completions",
  });
  const payload: Record<string, unknown> = {
    model,
    messages: [
      ...messages
        .filter((message) => message.role === "system")
        .map((message) => ({ role: "system", content: message.content })),
      ...buildChatMessages(messages),
    ],
    stream: client.stream,
    temperature: resolved.temperature,
    ...(resolved.maxTokens !== undefined ? { max_tokens: resolved.maxTokens } : {}),
    ...(resolved.responseFormat ? { response_format: resolved.responseFormat } : {}),
    ...(oaiCapabilities.supportsPromptCaching
      ? { prompt_cache_options: { mode: "implicit", ttl: "30m" } } : {}),
    ...defaultOpenAIChatExtra(client, model),
    ...extra,
  };
  if (client.stream) {
    payload.stream_options = { include_usage: true };
  }

  const response = await fetchWithProxy(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal,
  }, client.proxyUrl);
  await captureGatewayRequestId(response.headers);
  captureRetryAfterHint(response.headers);
  if (!response.ok) {
    const detail = await readErrorResponse(response);
    if (allowSystemRoleFallback && hasSystemMessages(messages) && isSystemRoleUnsupportedErrorText(detail)) {
      return chatCompletionViaCustomOpenAICompatible(
        client,
        model,
        foldSystemMessagesIntoFirstUser(messages),
        resolved,
        onStreamProgress,
        onTextDelta,
        signal,
        false,
      );
    }
    throw wrapLLMError(providerResponseError(detail, undefined, response.status), errorCtx);
  }

  if (!client.stream) {
    const json = await response.json() as any;
    // MiniMax M2.x 等模型可能把思考内容以 <think>...</think> 内联在 content 开头，
    // 剥掉起始处的完整 think 块，防止思考内容混进章节/对话正文（issue #329）。
    const content = stripLeadingThinkBlock(extractChatContent(json));
    if (!content) {
      throw wrapLLMError(new EmptyLLMResponseError("LLM returned empty response"), errorCtx);
    }
    return {
      content,
      ...(typeof json?.choices?.[0]?.finish_reason === "string" ? { finishReason: json.choices[0].finish_reason } : {}),
      usageReported: reportedTokenCount(json?.usage?.prompt_tokens) && reportedTokenCount(json?.usage?.completion_tokens),
      usage: nativeUsage(client, model, {
        promptTokens: json?.usage?.prompt_tokens ?? 0,
        completionTokens: json?.usage?.completion_tokens ?? 0,
        cacheReadTokens: json?.usage?.prompt_tokens_details?.cached_tokens ?? json?.usage?.prompt_cache_hit_tokens ?? 0,
        reasoningTokens: json?.usage?.completion_tokens_details?.reasoning_tokens,
        totalTokens: json?.usage?.total_tokens ?? 0,
      }),
    };
  }

  const reader = response.body?.getReader();
  if (!reader) throw wrapLLMError(new Error("Streaming body unavailable"), errorCtx);
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let usage = { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, reasoningTokens: undefined as number | undefined, totalTokens: 0 };
  let reportedInput = false;
  let reportedOutput = false;
  // 流式挂起护栏:网关/代理掐断长连接但流既不传数据也不关闭时,reader.read()
  // 会永久挂起(如 agnes 流式偶发不响应),planner 等下游将无限等待。
  // 空闲超过 STREAM_IDLE_TIMEOUT_MS 即 abort,让 read() 抛错 → 走外层重试。
  const streamIdleTimeoutMs = 45_000;
  const idleController = new AbortController();
  const idleAbort = () => idleController.abort();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(idleAbort, streamIdleTimeoutMs);
  };
  resetIdle();
  // OpenAI 协议的正常结束必须出现 [DONE] 哨兵或带 finish_reason 的 chunk。
  // 网关掐断长连接时流会"干净地"关闭但没有任何终止信号——那是截断，不是完成。
  let sawTerminal = false;
  let finishReason: string | undefined;
  const monitor = createStreamMonitor(onStreamProgress);
  const answerStream = createAnswerStream(monitor, onTextDelta);
  // 内联 <think>...</think> 的模型（如 MiniMax M2.x）：剥掉响应起始处的完整
  // think 块，思考内容既不并入正文也不通过 onTextDelta 发给 UI（issue #329）。
  const idleFailure = new Promise<never>((_resolve, reject) => {
    idleController.signal.addEventListener("abort", () => {
      reject(new Error(`LLM stream idle timeout after ${streamIdleTimeoutMs}ms`));
    }, { once: true });
  });

  try {
    while (true) {
      // 空闲超时:流挂起(无数据到达)时 abort,让 read() 抛 AbortError → 外层重试。
      const { value, done } = await Promise.race([
        reader.read(),
        idleFailure,
      ]);
      if (done) break;
      resetIdle();
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSseEvents(buffer);
      buffer = parsed.rest;
      for (const event of parsed.events) {
        if (!event.data) continue;
        if (event.data === "[DONE]") {
          sawTerminal = true;
          continue;
        }
        const json = JSON.parse(event.data);
        if (json?.choices?.[0]?.finish_reason) {
          sawTerminal = true;
          finishReason = String(json.choices[0].finish_reason);
        }
        const delta = extractChatDeltaContent(json);
        if (delta) {
          content += await answerStream.push(delta);
        }
        const reasoningDelta = extractChatDeltaReasoningContent(json);
        if (reasoningDelta) monitor.onReasoning(reasoningDelta);
        if (json?.usage) {
          reportedInput ||= reportedTokenCount(json.usage.prompt_tokens);
          reportedOutput ||= reportedTokenCount(json.usage.completion_tokens);
          usage = {
            promptTokens: json.usage.prompt_tokens ?? usage.promptTokens,
            completionTokens: json.usage.completion_tokens ?? usage.completionTokens,
            cacheReadTokens: json.usage.prompt_tokens_details?.cached_tokens ?? json.usage.prompt_cache_hit_tokens ?? usage.cacheReadTokens,
            reasoningTokens: json.usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoningTokens,
            totalTokens: json.usage.total_tokens ?? usage.totalTokens,
          };
        }
      }
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    await reader.cancel?.().catch(() => undefined);
    content += await answerStream.flush();
    monitor.stop();
  }

  const finalContent = content;
  if (!finalContent) {
    throw wrapLLMError(new EmptyLLMResponseError("LLM returned empty response from stream"), errorCtx);
  }
  if (!sawTerminal) {
    throw new PartialResponseError(finalContent, new Error("stream closed without [DONE]/finish_reason"));
  }
  return { content: finalContent, usageReported: reportedInput && reportedOutput, usage: nativeUsage(client, model, usage), ...(finishReason ? { finishReason } : {}) };
}

// === Simple Chat (used by all agents via BaseAgent.chat()) ===

/**
 * 这个错误是不是「网关不接受 response_format」。
 *
 * 判据要窄：只认同时提到 response_format 的 400/invalid 类错误。放宽了会把
 * 真正的参数错误也当成协议差异吞掉，然后以自由文本重试一次再失败，
 * 报错指向的位置就全错了。
 */
function rejectsResponseFormat(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message}` : String(error ?? "");
  if (!/response_format/i.test(text)) return false;
  return /\b400\b|invalid|must be|unsupported|not supported/i.test(text);
}

async function performChatCompletion(
  client: LLMClient,
  model: string,
  messages: ReadonlyArray<LLMMessage>,
  options?: {
    readonly temperature?: number;
    readonly maxTokens?: number;
    readonly webSearch?: boolean;
    readonly onStreamProgress?: OnStreamProgress;
    readonly onTextDelta?: (text: string) => unknown;
    readonly signal?: AbortSignal;
    readonly requestId?: string;
    // Diagnostics / connectivity checks want a fast pass-or-fail — set false to
    // skip the transient 502/503/429 retry+backoff (e.g. the doctor probe).
    readonly retry?: boolean;
    /**
     * OpenAI 兼容的结构化输出约束。只在调用方明确要求「整段响应必须是一个
     * JSON 对象」时传（如创作编排 worldview / title_synopsis / outline 骨架 /
     * character 这四个有 zod schema 校验的阶段）。
     *
     * 目的：把 JSON 合法性交给服务端约束解码，而不是靠加大 maxTokens 赌模型
     * 自己收尾——后者要动业务阈值且并不可靠。调用方仍须保留自己的解析回退，
     * 因为不是所有 OpenAI 兼容网关都真正实现了 response_format。
     * 自由文本阶段（章节正文、大纲细化）**不要**传，否则会破坏输出形态。
     */
    readonly responseFormat?: { readonly type: "json_object" };
  },
): Promise<LLMResponse> {
  if (isLlmStubEnabled()) return Promise.resolve(stubChatCompletion(messages, model));
  // 调用日志的「调用点」必须在入口同步取：进入排队/重试后原始调用方已不在同步栈上。
  const callSite = callerSite();
  // C1 (v2.0.0)：删除 maxTokensCap 机制。per-call 显式传的 maxTokens 永远不被裁剪。
  const compat = client._piModel?.compat;
  // 请求侧厂商差异统一查能力表（关思考参数、结构化调用的传输），见 model-capabilities。
  const { capabilities } = resolveRequestCapabilities({
    service: client.service,
    model,
    baseUrl: client._piModel?.baseUrl,
    thinkingFormat: compat && "thinkingFormat" in compat ? compat.thinkingFormat : undefined,
    api: client._piModel?.api ?? (client.provider === "anthropic" ? "anthropic-messages" : "openai-completions"),
  });
  const deepseekStructuredJson = Boolean(options?.responseFormat) && capabilities.structuredViaNative === true;
  const thinkingAllowed = resolveThinkingEnabled({ node: currentLlmCallScope().node });
  const disableThinking = Boolean(capabilities.disableThinkingPatch) && !thinkingAllowed;
  const thinkingPatch = resolveThinkingPatch({ capabilities, api: client._piModel?.api ?? (client.provider === "anthropic" ? "anthropic-messages" : "openai-completions"),
    model, enabled: thinkingAllowed, reasoning: client._piModel?.reasoning, extra: client.defaults.extra });
  const thinkingDiagnostics = { requestedThinking: thinkingAllowed,
    appliedThinkingMode: (!thinkingAllowed && capabilities.thinkingAlwaysOn ? "low" : thinkingAllowed ? "enabled" : "disabled") as "low" | "enabled" | "disabled" };
  const resolved = {
    temperature: clampTemperatureForModel(
      client.service,
      model,
      options?.temperature ?? client.defaults.temperature,
    ),
    maxTokens: options?.maxTokens ?? (typeof client.defaults.extra.max_tokens === "number" ? client.defaults.extra.max_tokens : undefined),
    // 将本次解析后的思考选择显式写入请求，直连和中转均不依赖 SDK/上游默认值。
    disableThinking,
    thinkingPatch,
    extra: {
      ...client.defaults.extra,
      ...(thinkingPatch ?? {}),
    },
    requestId: options?.requestId,
    ...(options?.responseFormat ? { responseFormat: options.responseFormat } : {}),
  };
  const onStreamProgress = options?.onStreamProgress;
  const onTextDelta = options?.onTextDelta;
  const signal = options?.signal;
  const errorCtx = { baseUrl: client._piModel?.baseUrl ?? "(unknown)", model, service: client.service };

  const logicalCallId = randomUUID();
  let physicalAttempt = 0;
  const attempt = async (
    withResponseFormat: boolean,
  ): Promise<LLMResponse> => withTransientLLMRetry(
    async () => {
      signal?.throwIfAborted();
      assertWithinContextWindow({
        piModel: resolvePiModel(client, model),
        model,
        estimatedInputTokens: estimateLLMMessagesTokens(messages),
        reservedOutputTokens: resolved.maxTokens ?? 0,
      });
      const effective = withResponseFormat
        ? resolved
        : { ...resolved, responseFormat: undefined };
      return logLlmCall({ model, service: client.service ?? client.provider, site: callSite, diagnostics: { logicalCallId, physicalAttempt: ++physicalAttempt, retryLayer: "provider", ...thinkingDiagnostics } }, () => recordCostAttempt({ logicalCallId, model, service: client.service ?? client.provider }, async () => {
        if (
          shouldUseNativeCustomTransport(client)
          // DeepSeek V4 默认开思考,pi-ai 路径的 onPayload 注入 response_format
          // 在非流式下不可靠;结构化 JSON 调用直接走原生 OpenAI 兼容传输,确保
          // response_format 写入请求体,避免思考模型把 JSON 拆坏。
          || (withResponseFormat && deepseekStructuredJson)
        ) {
          return chatCompletionViaCustomOpenAICompatible(client, model, messages, effective, onStreamProgress, onTextDelta, signal, false);
        }
        return chatCompletionViaPiAi(client, model, messages, effective, onStreamProgress, onTextDelta, signal);
      })).catch(async (error) => {
        if (!shouldUseNativeCustomTransport(client) || !hasSystemMessages(messages)
          || !isSystemRoleUnsupportedErrorText(error instanceof Error ? error.message : String(error))) throw error;
        return logLlmCall({ model, service: client.service ?? client.provider, site: callSite, diagnostics: { logicalCallId, physicalAttempt: ++physicalAttempt, retryLayer: "provider", ...thinkingDiagnostics } }, () => recordCostAttempt({ logicalCallId, model, service: client.service ?? client.provider }, () =>
          chatCompletionViaCustomOpenAICompatible(client, model, foldSystemMessagesIntoFirstUser(messages), effective, onStreamProgress, onTextDelta, signal, false)));
      });
    },
    // Retrying after UI text deltas have been emitted can duplicate visible
    // text; callers can also opt out (e.g. fast-fail diagnostics). An empty
    // response never emitted any text, so it stays retryable for streaming callers.
    { enabled: options?.retry ?? true, onlyEmpty: Boolean(onTextDelta), signal },
  );

  try {
    try {
      return await attempt(true);
    } catch (error) {
      /*
       * 网关**明确拒绝** response_format 时，去掉它重试一次。
       *
       * 上面那段注释说的「不是所有网关都真正实现了 response_format」，一直只
       * 覆盖了「装作支持但不生效」这一种；另一种是直接 400 打回来，例如
       * LM Studio：`'response_format.type' must be 'json_schema' or 'text'`。
       * 那种情况下整条链路会挂在一个纯粹的协议差异上——而调用方本来就都带着
       * 自己的 JSON 解析与 zod 校验，退回自由文本是能走通的。
       *
       * 只在这一种错误上退，不做通用兜底：response_format 是质量保障，
       * 无差别丢掉它会让本可以约束解码的网关也退化。
       */
      if (!rejectsResponseFormat(error) || !options?.responseFormat) throw error;
      console.warn(
        `[llm] ${errorCtx.baseUrl} 不接受 response_format(json_object)，`
        + `改用自由文本重试一次（依赖调用方自己的 JSON 解析）`,
      );
      return await attempt(false);
    }
  } catch (error) {
    // 注意：中断的流（PartialResponseError）不再"打捞"半截内容当成功返回——
    // 那会产出写到一半就结束的章节/设定文件。重试由 withTransientLLMRetry
    // 负责（完整重新生成）；重试耗尽后如实抛错。
    throw wrapLLMError(error, errorCtx);
  }
}

// === pi-ai Unified Implementation ===

/**
 * Build a pi-ai Model<Api> for a specific per-call model name.
 * The base template comes from client._piModel (created in createLLMClient);
 * we override .id / .name when the caller passes a different model string
 * (e.g. agent overrides).
 */
export function resolvePiModel(client: LLMClient, model: string): PiModel<PiApi> & { outputLimitKnown?: boolean } {
  const base = client._piModel!;
  if (base.id === model) return base;
  const card = lookupModel(client.service ?? "custom", model);
  return {
    ...base,
    id: model,
    name: model,
    maxTokens: card?.maxOutput ?? UNKNOWN_MODEL_FALLBACK_MAX_TOKENS,
    outputLimitKnown: typeof card?.maxOutput === "number" && card.maxOutput > 0,
    cost: resolveOfficialPricingModel(usageAuthority(client, model))?.cost
      ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

/** Convert skoob LLMMessage[] to pi-ai Context. */
function toPiContext(messages: ReadonlyArray<LLMMessage>): PiContext {
  const systemParts = messages.filter((m) => m.role === "system").map((m) => m.content);
  const systemPrompt = systemParts.length > 0 ? systemParts.join("\n\n") : undefined;
  const piMessages = messages
    .filter((m) => m.role !== "system")
    .map((m) => {
      if (m.role === "user") {
        return { role: "user" as const, content: m.content, timestamp: Date.now() };
      }
      // assistant
      return {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: m.content }],
        api: "openai-completions" as PiApi,
        provider: "openai",
        model: "",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop" as const,
        timestamp: Date.now(),
      };
    });
  return { systemPrompt, messages: piMessages };
}

/** Remove SDK output defaults on protocols with optional output limits; thinking fields stay untouched. */
export function applyExplicitOutputLimit(payload: unknown, model: Pick<PiModel<PiApi>, "api">, maxTokens?: number): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const body = { ...payload as Record<string, unknown> };
  const api = String(model.api);
  if (api === "openai-completions") {
    const field = "max_tokens" in body ? "max_tokens" : "max_completion_tokens";
    delete body.max_tokens;
    delete body.max_completion_tokens;
    if (maxTokens !== undefined) body[field] = maxTokens;
  } else if (api.endsWith("-responses")) {
    delete body.max_output_tokens;
    if (maxTokens !== undefined) body.max_output_tokens = maxTokens;
  } else if (api === "google-generative-ai" || api === "google-vertex") {
    const config = { ...body.config as Record<string, unknown> | undefined };
    delete config.maxOutputTokens;
    if (maxTokens !== undefined) config.maxOutputTokens = maxTokens;
    body.config = config;
  } else if (api === "mistral-conversations") {
    delete body.maxTokens;
    if (maxTokens !== undefined) body.maxTokens = maxTokens;
  } else if (api === "anthropic-messages") {
    if ((model as { outputLimitKnown?: boolean }).outputLimitKnown === false) delete body.max_tokens;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
  } else if (api === "bedrock-converse-stream") {
    const config = { ...body.inferenceConfig as Record<string, unknown> | undefined };
    if (maxTokens === undefined && !/claude/i.test(String((model as PiModel<PiApi>).id))) delete config.maxTokens;
    if (maxTokens !== undefined) config.maxTokens = maxTokens;
    body.inferenceConfig = config;
  }
  return body;
}

/**
 * pi-ai 传输路径的结构化输出注入。
 *
 * pi-ai 的 `StreamOptions` 没有 `response_format` 字段,但提供了官方的
 * `onPayload(payload, model)` —— 发送前改写请求体的钩子。用它补上该字段,
 * 既不用 fork pi-ai,也不用在这里另起一条重复的 HTTP 实现。
 *
 * 只对 OpenAI 系协议注入:
 * - `openai-completions` → `response_format: { type: "json_object" }`
 * - `*-responses`        → `text: { format: { type: "json_object" } }`
 *
 * anthropic-messages / google-generative-ai 等协议没有等价字段,返回 undefined
 * 表示不改写(pi-ai 约定),避免给它们塞进一个会被 400 拒绝的未知键。
 */
function injectResponseFormatIntoPiPayload(
  responseFormat: { readonly type: "json_object" } | undefined,
  payloadPatch?: Readonly<Record<string, unknown>>,
  maxTokens?: number,
): (payload: unknown, model: PiModel<PiApi>) => unknown | undefined {
  return (payload, piModel) => {
    if (!payload || typeof payload !== "object") return undefined;
    payload = applyExplicitOutputLimit(payload, piModel, maxTokens);
    const api = String(piModel.api);
    if (api === "openai-completions") {
      return {
        ...(payload as Record<string, unknown>),
        ...(responseFormat ? { response_format: responseFormat } : {}),
        // pi-ai 只在识别出 DeepSeek 官方地址时才写 thinking；经中转站的模型识别不到，
        // 上游按默认开思考。这里写入能力表给出的思考/控深参数（thinkingPatch +
        // alwaysPatch，如 kimi-k3 的 reasoning_effort），与原生传输的 extra 一致。
        ...(payloadPatch ?? {}),
      };
    }
    if (api.endsWith("-responses")) {
      const original = payload as Record<string, unknown>;
      return responsesThinkingPayload({
        ...original,
        ...(payloadPatch ?? {}),
        ...(payloadPatch?.reasoning && typeof payloadPatch.reasoning === "object"
          ? { reasoning: { ...(original.reasoning as Record<string, unknown> | undefined), ...payloadPatch.reasoning } } : {}),
        ...(responseFormat ? { text: { ...(original.text as Record<string, unknown> | undefined), format: responseFormat } } : {}),
      }, payloadPatch ?? {});
    }
    const wire = thinkingPayload({ ...payload as Record<string, unknown>, ...payloadPatch }, api, payloadPatch ?? {});
    assertRequiredModelParameters(wire, piModel);
    return wire;
  };
}

async function chatCompletionViaPiAi(
  client: LLMClient,
  model: string,
  messages: ReadonlyArray<LLMMessage>,
  resolved: ResolvedChatOptions,
  onStreamProgress?: OnStreamProgress,
  onTextDelta?: (text: string) => unknown,
  signal?: AbortSignal,
): Promise<LLMResponse> {
  const piModel = resolvePiModel(client, model);
  const context = toPiContext(messages);
  const payloadPatch = { ...stripReservedKeys(resolved.extra), ...defaultOpenAIChatExtra(client, model), ...resolved.thinkingPatch };
  const streamOpts = {
    // chatCompletion owns transient retries and records every physical attempt.
    maxRetries: 0,
    onResponse: async (response: { status: number; headers: Record<string, string> }) => {
      const headers = new Headers(response.headers);
      await captureGatewayRequestId(headers);
      captureRetryAfterHint(headers);
      if (response.status >= 400) noteLlmErrorResponse(response.status, "", parseRetryAfterMs(headers));
    },
    temperature: resolved.temperature,
    maxTokens: resolved.maxTokens,
    apiKey: client._apiKey,
    headers: withRequestIdHeader(client, mergeUserAgent(piModel.headers), resolved.requestId),
    sessionId: resolved.requestId,
    signal,
    // 结构化输出 / 关思考:pi-ai 无原生选项,经官方 onPayload 钩子注入(仅 OpenAI 系协议)。
    // thinkingPatch 含 kimi-k3 类「关不掉就用 reasoning_effort=low 降深替代」的形态。
    // 原厂恒定参数也必须覆盖 SDK 自行生成的参数，直连与中转保持同一策略。
    onPayload: injectResponseFormatIntoPiPayload(resolved.responseFormat, payloadPatch, resolved.maxTokens),
  };

  if (!client.stream) {
    const response = await piCompleteSimple(piModel, context, streamOpts);
    const usage = response.usage ?? emptyPiUsage(0, 0);
    if (response.stopReason === "error" && response.errorMessage) {
      throw providerResponseError(response.errorMessage, response.content);
    }
    const content = stripLeadingThinkBlock(response.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join(""));
    if (!content) {
      const diag = `usage=${usage.input}+${usage.output}`;
      console.warn(`[skoob] LLM 非流式响应无文本内容 (${diag})`);
      throw new EmptyLLMResponseError(`LLM returned empty response (${diag})`);
    }
    return {
      content,
      usageReported: observedPiUsage(response.usage),
      usage: llmUsageFromPiUsage(usageAuthority(client, model), usage),
      finishReason: response.stopReason,
    };
  }

  const eventStream = piStreamSimple(piModel, context, streamOpts);
  const readThinking = createVisibleThinkingReader();
  const chunks: string[] = [];
  const monitor = createStreamMonitor(onStreamProgress);
  const answerStream = createAnswerStream(monitor, onTextDelta);
  // 与原生路径一致：剥掉响应起始处内联的 <think>...</think>。以前这条路径漏了，
  // 自定义服务上的 DeepSeek-R1 类模型把思考写进 content，拆书开卷师 JSON 解析失败、
  // 用户反复重试都一样（2026-09-24 用户 313，custom deepseek-v4-pro）。
  let inputTokens = 0;
  let outputTokens = 0;
  let finalUsage: PiUsage | undefined;
  let sawDone = false;
  let finishReason: string | undefined;

  try {
    for await (const event of eventStream) {
      if (event.type === "text_delta") {
        const emittable = await answerStream.push(event.delta);
        if (emittable) chunks.push(emittable);
      }
      const thought = readThinking.read(event);
      if (thought) monitor.onReasoning(thought.text);
      if (event.type === "done" || event.type === "error") {
        const msg = event.type === "done" ? event.message : event.error;
        for (const finalThought of readThinking.complete(msg)) monitor.onReasoning(finalThought.text);
        inputTokens = msg.usage?.input ?? 0;
        outputTokens = msg.usage?.output ?? 0;
        finalUsage = msg.usage;
        if (event.type === "done") {
          sawDone = true;
          finishReason = msg.stopReason;
        }
        if (event.type === "error" && msg.errorMessage) {
          const partial = chunks.join("");
          if (partial) {
            throw new PartialResponseError(partial, new Error(msg.errorMessage));
          }
          throw providerResponseError(msg.errorMessage, msg.content);
        }
      }
    }
  } catch (streamError) {
    const tail = await answerStream.flush();
    if (tail) chunks.push(tail);
    monitor.stop();
    if (streamError instanceof PartialResponseError || streamError instanceof LLMOutputSinkError) throw streamError;
    const partial = chunks.join("");
    if (partial) {
      // 带着已收到的部分内容抛 PartialResponseError，让瞬时重试整体重新生成
      throw new PartialResponseError(partial, streamError);
    }
    throw streamError;
  } finally {
    const tail = await answerStream.flush();
    if (tail) chunks.push(tail);
    monitor.stop();
  }

  const content = chunks.join("");
  if (!content) {
    const diag = `usage=${inputTokens}+${outputTokens}`;
    console.warn(`[skoob] LLM 流式响应无文本内容 (${diag})`);
    throw new EmptyLLMResponseError(`LLM returned empty response from stream (${diag})`);
  }
  if (!sawDone) {
    // 事件流没有以 done 收尾就结束 = 上游把流掐断了，内容不可信
    throw new PartialResponseError(content, new Error("stream ended without done event"));
  }

  return {
    content,
    usageReported: observedPiUsage(finalUsage),
    usage: llmUsageFromPiUsage(
      usageAuthority(client, model),
      finalUsage ?? emptyPiUsage(inputTokens, outputTokens),
    ),
    finishReason,
  };
}

function nativeUsage(
  client: LLMClient,
  model: string,
  usage: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
    readonly reasoningTokens?: number;
    readonly totalTokens?: number;
    readonly promptIncludesCacheTokens?: boolean;
  },
): LLMUsage {
  const result = llmUsageFromNativeTokens({
    ...usageAuthority(client, model),
    ...usage,
  });
  // 逐次缓存日志默认关闭（每次调用一行会刷屏；聚合看 llm_call_log 看板）。排障时 SKOOB_LLM_CACHE_LOG=1 打开。
  const hit = result.cacheReadTokens ?? 0;
  const write = result.cacheWriteTokens ?? 0;
  if (process.env.SKOOB_LLM_CACHE_LOG === "1" && (hit > 0 || write > 0)) {
    // 分母是全部输入：result.promptTokens 已是扣除缓存后的新鲜输入（两种协议口径在此统一）。
    const totalInput = result.promptTokens + hit + write;
    const pct = totalInput > 0 ? Math.round((hit / totalInput) * 100) : 0;
    console.info(`[llm:cache] ${model} service=${client.service} hit=${hit.toLocaleString()} write=${write.toLocaleString()} hit_rate=${pct}%`);
  }
  return result;
}

function usageAuthority(client: LLMClient, model: string) {
  return {
    service: client.service,
    model,
    baseUrl: client._piModel?.baseUrl ?? "",
  };
}

function emptyPiUsage(input: number, output: number): PiUsage {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** 仅供单测：把窄判据暴露出来，免得只能靠起一个假网关才能验。 */
export const __testing = {
  rejectsResponseFormat,
  parseRetryAfterMs,
  captureRetryAfterHint,
  withTransientLLMRetry,
};

/** All model transports share the same admission policy, including retries. */
export function chatCompletion(...args: Parameters<typeof performChatCompletion>): Promise<LLMResponse> {
  const [client, model, messages, options] = args;
  if (isLlmStubEnabled()) return Promise.resolve(stubChatCompletion(messages, model));
  const provider = client.service ?? client._piModel?.baseUrl ?? client.provider;
  return withModelAdmission(provider, options?.signal, async (signal) => {
    const response = await performChatCompletion(client, model, messages, { ...options, signal });
    // Already received text and provider usage are durable before acknowledging cancellation.
    if (signal?.aborted) throw Object.assign(new Error("Model response received; execution paused before local completion.", { cause: signal.reason }), {
      name: "AbortError", partialContent: response.content, usage: response.usage, usageReported: response.usageReported, finishReason: response.finishReason,
    });
    return response;
  })
    .then(normalizeModelResponse);
}

/**
 * 模型输出的统一出口（2026-09-24）：不管走哪条传输（原生 OpenAI 兼容、Anthropic 兼容、
 * pi-ai 流式/非流式），返回给业务前都在这里清洗一次，按输出形态处理，不按厂商。
 * 目前是去掉开头内联的 <think>…</think>——各传输路径里的同名处理只管流式增量不外泄到 UI，
 * 最终结果以这里为准。JSON 的取主体与修复由 parseModelJson 统一负责。
 */
function normalizeModelResponse(response: LLMResponse): LLMResponse {
  const content = stripLeadingThinkBlock(response.content);
  return content === response.content ? response : { ...response, content };
}
