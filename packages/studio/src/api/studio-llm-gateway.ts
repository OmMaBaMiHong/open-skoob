/**
 * Studio LLM 网关 — 将 core 的 `createLLMClient`(chatCompletion)适配为
 * 天衍引擎的 `LlmGateway`。
 *
 * 天衍 wonderwall 的 SocialAgent 通过 `generateText({tools, maxSteps})` 拿到
 * `toolCalls` 后自行执行动作。本适配层把工具列表编码进 system prompt,让模型
 * 输出严格 JSON(`{"action": "...", "args": {...}}`),再解析为 `toolCalls`,
 * 与 core tianyan 运行时的 JSON 动作语义一致。
 */
import type { LLMClient, LLMMessage, LLMResponse } from "@skoob/core";
import { randomUUID, createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { zodToJsonSchema } from "zod-to-json-schema";
import { chatCompletion, currentLlmCallScope, withLlmCallScope, estimateLLMMessagesTokens } from "@skoob/core";
import { getServiceApiKey } from "@skoob/core";
import { createLLMClient } from "@skoob/core";
import { parseModelJson } from "@skoob/core";
import type { ProjectConfig } from "@skoob/core";
import type {
  EngineGenerateOptions,
  EngineGenerateResult,
  EngineToolCall,
  LlmGateway,
} from "@skoob/tianyan";

import { availableContextInputTokens, fitOptionalContextEntries } from "@skoob/memory/context";

export interface StudioLlmGatewayOptions {
  /** 项目根。key 已改为按用户查库(user_credential),这里只用于配置解析。 */
  readonly projectRoot: string;
  /** 当前 LLM 配置(service/baseUrl/model)。 */
  readonly config: ProjectConfig["llm"];
  /** 可选的超时毫秒数。 */
  timeoutMs?: number;
  /** Already resolved against the current user and execution selection. */
  readonly client?: LLMClient;
  /** Private, user-scoped failure evidence; never exposed in application logs. */
  readonly diagnosticDir?: string;
}

function toLLMMessages(
  system: string | undefined,
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>,
): LLMMessage[] {
  const out: LLMMessage[] = [];
  if (system) {
    out.push({ role: "system", content: system });
  }
  for (const m of messages) {
    out.push({ role: m.role, content: m.content });
  }
  return out;
}

/** 把工具定义编码为 JSON schema 提示块。 */
function renderTools(tools: EngineGenerateOptions["tools"]): string {
  if (!tools || Object.keys(tools).length === 0) return "";
  const lines = Object.entries(tools).map(([name, spec]) => {
    const schema = zodToJsonSchema(spec.parameters, { target: "jsonSchema7" });
    return `- "${name}": ${spec.description} (args schema: ${JSON.stringify(schema)})`;
  });
  return [
    "AVAILABLE ACTIONS (choose exactly one):",
    ...lines,
  ].join("\n");
}

/** Parse the whole root, never salvage an inner object from truncated output. */
function parseJsonObject(text: string): Record<string, unknown> {
  // 统一解析：思考块、围栏、前后说明；截断时不会从内层回捞子对象（取第一个根到末尾，解析失败）。
  const parsed = parseModelJson<unknown>(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected one complete JSON object");
  return parsed as Record<string, unknown>;
}

/** Invalid model decisions must never be counted as successful silent turns. */
function parseToolCalls(text: string, knownTools: Set<string>): EngineToolCall[] {
  try {
    // 模型常在字符串里写裸换行，JSON.parse 会抛 Bad control character——先容错修一次。
    const parsed = parseJsonObject(text);
    const action = String(parsed.action ?? parsed.tool ?? parsed.tool_name ?? "");
    if (!action || !knownTools.has(action)) throw new Error(`未知仿真动作: ${action || "(empty)"}`);
    // 参数容错:模型可能把参数(如 post_id)放在顶层而非 args 内
    // ({action, post_id, content} 而不是 {action, args:{post_id, content}})
    // ——顶层除动作标识外的字段合并进 args,否则 create_comment 等动作
    // 拿不到 post_id,评论静默失败(对话流只有正文没有回帖关联)。
    // memo 是认知板搭车字段(SocialAgent 自行从原文解析),绝不能混进动作参数。
    const nested = (parsed.args ?? parsed.arguments ?? {}) as Record<string, unknown>;
    const args: Record<string, unknown> = { ...nested };
    for (const [key, value] of Object.entries(parsed)) {
      if (key === "action" || key === "tool" || key === "tool_name" || key === "args" || key === "arguments" || key === "memo") continue;
      if (value === undefined || value === null) continue;
      if (args[key] === undefined) args[key] = value;
    }
    return [{ toolName: action, args }];
  } catch (error) {
    throw new Error(`仿真动作解析失败: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function createStudioLlmGateway(options: StudioLlmGatewayOptions): Promise<LlmGateway & { readonly client: ReturnType<typeof createLLMClient>; readonly model: string }> {
  const serviceKey = typeof options.config.service === "string" ? options.config.service : undefined;
  const apiKey = !options.client && serviceKey
    ? await getServiceApiKey(options.projectRoot, serviceKey)
    : undefined;
  const client = options.client ?? createLLMClient({
    ...options.config,
    apiKey: apiKey ?? (options.config as { apiKey?: string }).apiKey ?? "",
  });
  const model = options.config.model;
  async function complete(
    messages: LLMMessage[],
    temperature?: number,
    maxTokens?: number,
    signal?: AbortSignal,
    structured = false,
    requestId?: string,
  ) {
    signal?.throwIfAborted();
    // 天衍流水线的 LLM 调用必须有超时:agnes 网络挂起时若无超时,会永远卡住
    // (如 NER 抽取 addText 永不返回 → 图谱不出现 → 七步不启动)。
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? 120_000;
    const timer = setTimeout(() => controller.abort(new DOMException(`仿真模型 ${model} 请求超时（${Math.ceil(timeoutMs / 1000)} 秒），可从已保存进度重试。`, "TimeoutError")), timeoutMs);
    const started = Date.now();
    console.log(`[tianyan-llm] call model=${model} baseUrl=${options.config.baseUrl ?? "?"} proxyUrl=${options.config.proxyUrl ?? "(env)"}`);
    try {
      const response = await chatCompletion(client, model, messages, {
        temperature,
        ...(maxTokens === undefined ? {} : { maxTokens }),
        requestId,
        ...(structured ? { responseFormat: { type: "json_object" as const } } : {}),
        // 允许 429/502/503 退避重试:agnes 限流时立即失败会中断流水线。
        retry: true,
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      });
      console.log(`[tianyan-llm] done request=${requestId ?? "-"} in ${Date.now() - started}ms tokens=${response.usage?.completionTokens ?? "?"} finish=${response.finishReason ?? "unknown"} chars=${response.content.length}`);
      return response;
    } catch (error) {
      console.error(`[tianyan-llm] FAILED after ${Date.now() - started}ms: ${error instanceof Error ? error.message : String(error)}`);
      if (signal?.aborted) throw signal.reason;
      if (controller.signal.aborted) throw controller.signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function structured<T>(
    original: LLMMessage[], validate: (text: string) => T,
    temperature?: number, requestedTokens?: number, signal?: AbortSignal,
    requiredOriginal: LLMMessage[] = original,
  ) {
    const callId = randomUUID();
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let messages = original;
    const maxTokens = requestedTokens;
    let timeoutRetried = false;
    for (let attempt = 0; ; attempt++) {
      let response: LLMResponse | undefined;
      try {
        response = await complete(messages, temperature, maxTokens, signal, true, `${callId}-${attempt + 1}`);
        signal?.throwIfAborted();
        for (const key of ["promptTokens", "completionTokens", "totalTokens"] as const) usage[key] += response.usage?.[key] ?? 0;
        if (["length", "max_tokens"].includes(response.finishReason ?? "")) throw new Error("模型达到输出长度限制，尚未确认完整结果");
        return { output: validate(response.content), response, usage };
      } catch (error) {
        signal?.throwIfAborted();
        const timeout = error instanceof Error && error.name === "TimeoutError";
        // Provider already retries transient network failures. Do not multiply
        // those retries, retry permission/billing errors, or swallow cancellation.
        if (!response && (!timeout || timeoutRetried)) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const kind = timeout ? "timeout"
          : ["length", "max_tokens"].includes(response?.finishReason ?? "") ? "length"
          : /unexpected end|unterminated string/i.test(message) ? "incomplete_json" : "invalid_json_or_schema";
        const content = response?.content ?? "";
        const evidence = { callId, attempt: attempt + 1, model, kind, maxTokens,
          finishReason: response?.finishReason ?? null, usage: response?.usage ?? null,
          chars: content.length, sha256: createHash("sha256").update(content).digest("hex"),
          error: message, content, createdAt: new Date().toISOString() };
        if (options.diagnosticDir) {
          try {
            mkdirSync(options.diagnosticDir, { recursive: true, mode: 0o700 });
            writeFileSync(join(options.diagnosticDir, `${callId}-${attempt + 1}.json`), JSON.stringify(evidence), { mode: 0o600 });
          } catch { console.warn(`[tianyan-llm] diagnostic write failed call=${callId}`); }
        }
        console.warn(`[tianyan-llm] recovery call=${callId} attempt=${attempt + 1} model=${model} kind=${kind} finish=${response?.finishReason ?? "unknown"} chars=${content.length}`);
        if (attempt >= 2) throw error;
        if (timeout) {
          timeoutRetried = true;
          await delay(500, undefined, { signal });
          continue;
        }
        const limited = kind === "length";
        // Replace previous correction messages instead of accumulating malformed
        // outputs into an ever growing prompt. All original story constraints stay.
        // Optional recall must not crowd out recovery instructions.
        messages = [...requiredOriginal,
          // A length-limited answer may be huge; regenerate from the original
          // task without feeding that partial answer back into the context.
          ...(limited ? [] : [{ role: "assistant" as const, content }]),
          { role: "user", content: limited
            ? "The previous response reached the output limit and was NOT executed. Return the complete required JSON object again. Include every required field. Keep values concise and omit explanations or repeated narration. Do not return a continuation or patch."
            : `The previous response was NOT executed. Correct this validation error: ${message}. Return one complete JSON object matching the required schema. Escape quotes inside strings. No prose, no patch.` },
        ];
      }
    }
  }

  async function generateTextScoped(opts: EngineGenerateOptions): Promise<EngineGenerateResult> {
      const knownTools = new Set(Object.keys(opts.tools ?? {}));
      const toolBlock = renderTools(opts.tools);
      const system = opts.system ?? "";
      // 工具清单与格式要求对同一平台的所有智能体一致，放在最前面；智能体自己的 system
      // （共享平台说明 → 个人画像 → 逐轮信念）接在后面，前缀缓存才能覆盖尽量长的公共段。
      const prompt = [
        toolBlock,
        knownTools.size > 0 ? `Respond with ONLY a JSON object of the form {"action": "<one of AVAILABLE ACTIONS>", "args": {...}, "memo": {"kind": "FACT" | "FAIL" | "CLAIM", "text": "<=40 chars"}}. The "memo" field is optional and does NOT consume your action: attach it whenever you confirmed a world fact (FACT), hit a dead end you should never retry (FAIL), or want to note the storyline you are currently pushing (CLAIM). No markdown, no prose.` : "",
        system,
      ].filter(Boolean).join("\n\n");

      // opts.system 已经并入上面的 prompt；调用方若在 messages 里再放同一段 system，
      // 原样透传会让整段系统提示在一次请求里发两遍（仿真每次决策多付一倍输入）。
      const conversation = opts.system
        ? opts.messages.filter((m) => m.role !== "system")
        : opts.messages;
      const baseMessages = toLLMMessages(prompt, conversation.map((m) => ({ role: m.role, content: m.content })));
      const appendOptional = (entries: ReadonlyArray<{ excerpt?: string }>): LLMMessage[] => {
        if (!entries.length) return baseMessages;
        let lastUser = baseMessages.length - 1;
        while (lastUser >= 0 && baseMessages[lastUser].role !== "user") lastUser--;
        const text = entries.map(entry => entry.excerpt).join("\n\n");
        if (lastUser < 0) return [...baseMessages, { role: "user", content: text }];
        return baseMessages.map((message, index) => index === lastUser
          ? { ...message, content: `${message.content}\n\n${text}` } : message);
      };
      const seen = new Set<string>();
      const optionalEntries = (opts.optionalContext ?? []).filter(entry => {
        if (!entry.content.trim() || seen.has(entry.content)) return false;
        seen.add(entry.content);
        return true;
      }).map(entry => ({ source: entry.source, excerpt: entry.content }));
      const fitted = fitOptionalContextEntries({
        requiredEntries: [], optionalEntries,
        availableInputTokens: availableContextInputTokens({
          contextWindowTokens: client._piModel?.contextWindow,
          reservedOutputTokens: opts.maxTokens ?? 0,
        }),
        estimateTokens: entries => estimateLLMMessagesTokens(appendOptional(entries)),
      });
      const messages = appendOptional(fitted.entries);
      if (optionalEntries.length) console.log(`[tianyan-context] optionalUsed=${fitted.includedOptional.length} optionalOmitted=${fitted.omittedOptional.length} estimatedInput=${estimateLLMMessagesTokens(messages)}`);
      if (knownTools.size === 0) {
        const response = await complete(messages, opts.temperature, opts.maxTokens, opts.signal);
        return { text: response.content, toolCalls: [], finishReason: response.finishReason ?? "stop", usage: response.usage };
      }
      const result = await structured(messages, text => {
        const calls = parseToolCalls(text, knownTools);
        for (const call of calls) {
          const checked = opts.tools![call.toolName]!.parameters.safeParse(call.args);
          if (!checked.success) throw new Error(`仿真动作 ${call.toolName} 参数无效: ${checked.error.message}`);
          call.args = checked.data as Record<string, unknown>;
        }
        return calls;
      }, opts.temperature, opts.maxTokens, opts.signal, baseMessages);
      return { text: result.response.content, toolCalls: result.output, finishReason: "tool-calls", usage: result.usage };
  }

  return {
    async generateText(opts: EngineGenerateOptions): Promise<EngineGenerateResult> {
      return withLlmCallScope({ node: Object.keys(opts.tools ?? {}).length > 0 ? "sim.decision" : "sim.text" }, () => generateTextScoped(opts));
    },
    async chat(prompt: string, provider?: string): Promise<string> {
      void provider;
      return withLlmCallScope({ node: "sim.text" }, async () => (await complete([{ role: "user", content: prompt }])).content);
    },
    async chatWithMessages(
      messages: Array<{ role: "system" | "user"; content: string }>,
      options?: { temperature?: number; maxTokens?: number; provider?: string; signal?: AbortSignal },
    ): Promise<string | null> {
      return withLlmCallScope({ node: "sim.text" }, async () => {
        const text = await complete(toLLMMessages(undefined, messages), options?.temperature, options?.maxTokens, options?.signal);
        return text.content || null;
      });
    },
    async chatJson(
      messages: Array<{ role: "system" | "user"; content: string }>,
      options?: { temperature?: number; maxTokens?: number; provider?: string; signal?: AbortSignal },
    ): Promise<Record<string, unknown>> {
      // 仿真精华提炼等外层已标注节点时保留外层标签。
      return withLlmCallScope({ node: currentLlmCallScope()?.node?.startsWith("sim.digest.") ? undefined : "sim.json" }, async () => (await structured(
        toLLMMessages("Return one complete JSON object. No markdown or explanations.", messages),
        parseJsonObject, options?.temperature ?? 0.1, options?.maxTokens, options?.signal,
      )).output);
    },
    // 底层 LLMClient/模型暴露(工厂/灵感等场景用 chatCompletion(client, model, ...))。
    client,
    model,
  };
}
