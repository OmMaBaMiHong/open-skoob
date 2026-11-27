/**
 * LLM gateway — the minimal LLM surface the wonderwall engine needs.
 *
 * 从 skoob-tianyan 的 NestJS LlmService 提炼出的接口:引擎只依赖
 * `generateText` / `chatJson` / `chatWithMessages` / `chat` 四个方法,
 * 具体模型/工具调用实现由 studio server 注入(参考 Phase 5 Task 2 Step 3:
 * "LLM/neo4j 用 studio 现有配置懒加载")。测试注入 fakeLlm。
 *
 * 工具定义为引擎自有类型(description + parameters),不依赖 ai SDK 版本;
 * 网关实现方负责转换成其 provider 需要的格式。
 */
import type { z } from "zod";

/** 引擎自有的工具规格(对应 tianyan LlmService 里 ai v4 `tool()` 的入参)。 */
export interface EngineToolSpec {
  description: string;
  parameters: z.ZodTypeAny;
}

/** 消息角色。 */
export type EngineMessageRole = "system" | "user" | "assistant";

/** 引擎自有的消息类型(替代 ai v4 `CoreMessage`,避免依赖 ai SDK 版本)。 */
export interface EngineMessage {
  role: EngineMessageRole;
  content: string;
}

/** LLM 返回的工具调用(对应 tianyan LlmService 里 `toolCalls` 的条目)。 */
export interface EngineToolCall {
  toolName: string;
  args: Record<string, unknown>;
}

/** generateText 返回结果(对应 tianyan LlmService.generateText 的返回)。 */
export interface EngineGenerateResult {
  text: string;
  toolCalls: EngineToolCall[];
  finishReason: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

/** generateText 入参。 */
export interface EngineGenerateOptions {
  signal?: AbortSignal;
  system?: string;
  messages: EngineMessage[];
  /** Reusable observations/history; the host includes only what fits after the actual request. */
  optionalContext?: ReadonlyArray<{ source: string; content: string }>;
  tools?: Record<string, EngineToolSpec>;
  maxSteps?: number;
  temperature?: number;
  maxTokens?: number;
  provider?: string;
}

/** chatWithMessages / chatJson 共用选项。 */
export interface EngineChatOptions {
  signal?: AbortSignal;
  provider?: string;
  temperature?: number;
  maxTokens?: number;
  model?: string;
  repairTruncated?: boolean;
  /** JSON object 输出请求(网关实现决定如何满足)。 */
  responseFormat?: { type: string };
}

/** 引擎 LLM 网关接口。 */
export interface LlmGateway {
  generateText(options: EngineGenerateOptions): Promise<EngineGenerateResult>;
  chat(prompt: string, provider?: string): Promise<string>;
  chatWithMessages(
    messages: Array<{ role: "system" | "user"; content: string }>,
    options?: EngineChatOptions,
  ): Promise<string | null>;
  chatJson(
    messages: Array<{ role: "system" | "user"; content: string }>,
    options?: EngineChatOptions,
  ): Promise<Record<string, unknown>>;
}
