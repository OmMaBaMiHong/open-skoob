/**
 * 书聊历史压缩（审计 P0-2：书籍/对话会话此前零压缩、超窗即失败）。
 *
 * 复用 memory 包的 commit-before-projection 压缩器（createGeneralContextTransform）：
 * 历史估超窗口预算时，把较旧消息摘要成一条「历史证据摘要」，保留最近消息组与最新用户
 * 请求；摘要增量更新并按前缀哈希校验，未超预算时零开销直通。
 *
 * 口径（审计复核）：
 * - 摘要请求由调用方注入的 stream 发出——与会话同一条传输、同一把 apiKey、同一套
 *   thinking 策略与 llm_call_log 记账；此前直接 completeSimple 不带 key，库里配 key
 *   的用户每次摘要都失败，压缩形同虚设。
 * - token 估算与窗口守卫同口径（estimatePiContextTokens，CJK 1 字 ≈ 1 token）。
 * - 资料包、能力引用等压缩后才注入的消息作为固定开销先扣出预算。
 * - 摘要落库由 onCompacted 回调负责（随 transcript 持久化），驱逐重建后恢复直接复用。
 *
 * 摘要失败由共享压缩器保留最新请求/工具组、省略可选历史；原始记录不变。
 * 用户取消与真实保护区超窗继续上抛，避免把取消误当成降级。
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Context as PiContext,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai/compat";
import {
  createGeneralContextTransform,
  type BookTruthContextPlan,
  type GeneralContextCompaction,
  type GeneralContextEstimateRequest,
  type GeneralContextSummaryRequest,
} from "@skoob/memory/context";
import { estimatePiContextTokens } from "../llm/provider.js";
import { withLlmCallScope } from "../llm/call-log.js";
import { withMechanicalThinkingPolicy } from "../llm/thinking-policy.js";
import { CONTEXT_ROLL_SHARE } from "../llm/context-overflow.js";

export interface ContextCompressionNotice {
  readonly category: "session_context";
  readonly phase: "start" | "end";
  readonly sources: ReadonlyArray<string>;
}

export type SummaryStreamFn = (
  model: Model<Api>,
  context: PiContext,
  options: SimpleStreamOptions,
) => AssistantMessageEventStream;

export interface BookHistoryCompactionRecord {
  readonly summary: string;
  /** 被摘要前缀里的最后一条原始消息（调用方据此映射 transcript seq）。 */
  readonly lastSummarizedMessage: AgentMessage;
}

export interface BookHistoryCompressionOptions {
  /** The durable host can reuse the exact shared compaction record after recovery. */
  readonly initial?: GeneralContextCompaction;
  readonly commit?: (record: GeneralContextCompaction, signal?: AbortSignal) => Promise<void>;
  /** 与会话同一个 model 实例：摘要请求走同一条传输与配额。 */
  readonly model: Model<Api>;
  readonly systemPrompt: string;
  readonly tools?: ReadonlyArray<unknown>;
  readonly reservedOutputTokens: number;
  /** 摘要请求的传输（调用方负责 apiKey、thinking 策略、窗口守卫与调用记账）。 */
  readonly stream: SummaryStreamFn;
  readonly onContextCompression?: (notice: ContextCompressionNotice) => void;
  /** 摘要提交后回调（持久化用）；失败只告警，不影响本次投影。 */
  readonly onCompacted?: (record: BookHistoryCompactionRecord) => Promise<void>;
}

const SUMMARY_SYSTEM_PROMPT = [
  "You are the conversation context compiler for a long-running novel-writing session.",
  "Summarize the given historical messages into dense evidence for continuing the work:",
  "keep binding user decisions, unresolved questions, character/plot state changes,",
  "file paths and tool receipts that still matter; drop pleasantries and superseded drafts.",
  "Write in the dominant language of the messages. Output only the summary.",
].join(" ");

/** 与窗口守卫（guardedStreamSimple → estimatePiContextTokens）同一口径。 */
function estimateTokens(request: GeneralContextEstimateRequest): number {
  return estimatePiContextTokens({
    systemPrompt: request.systemPrompt,
    messages: request.messages as PiContext["messages"],
    ...(request.tools && request.tools.length > 0 ? { tools: request.tools as PiContext["tools"] } : {}),
  });
}

export function estimateInjectedTokens(messages: ReadonlyArray<AgentMessage>): number {
  return messages.length === 0 ? 0 : estimateTokens({ systemPrompt: "", messages: [...messages] });
}

function textOfAssistantMessage(message: AssistantMessage): string {
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("")
    .trim();
}

export function createBookHistoryCompressionTransform(options: BookHistoryCompressionOptions) {
  let projecting: AgentMessage[] = [];
  const engine = createGeneralContextTransform({
    initial: options.initial,
    summarySystemPrompt: SUMMARY_SYSTEM_PROMPT,
    summarize: async (request: GeneralContextSummaryRequest, signal?: AbortSignal) => {
      const message = await withLlmCallScope({ node: "context.summary", stage: "context.summary" }, () =>
        withMechanicalThinkingPolicy("context.summary", () => options.stream(options.model, {
          systemPrompt: SUMMARY_SYSTEM_PROMPT,
          messages: [{ role: "user", content: JSON.stringify(request), timestamp: Date.now() }],
          tools: [],
        }, {
          ...(signal ? { signal } : {}),
        }).result()));
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw new Error(`history summary request failed: ${message.errorMessage ?? message.stopReason}`);
      }
      const summary = textOfAssistantMessage(message);
      if (!summary) throw new Error("history summary returned empty content");
      return summary;
    },
    commit: async (record: GeneralContextCompaction, signal?: AbortSignal) => {
      // Canonical host commits are authoritative; do not downgrade a lost lease.
      await options.commit?.(record, signal);
      const lastSummarizedMessage = projecting[record.firstKept - 1];
      if (!options.onCompacted || !lastSummarizedMessage) return;
      try {
        await options.onCompacted({ summary: record.summary, lastSummarizedMessage });
      } catch (error) {
        console.warn(`[book-context] 历史摘要落库失败（本次投影照常）：${error instanceof Error ? error.message : String(error)}`);
      }
    },
    estimateTokens,
    makeError: (code, message) => {
      const error = new Error(`${code}: ${message}`);
      error.name = code;
      return error;
    },
  });

  return async (
    messages: AgentMessage[],
    signal?: AbortSignal,
    fixedInputTokens = 0,
    sourceMessages = messages,
  ): Promise<AgentMessage[]> => {
    const stateBefore = engine.getState();
    let projected: AgentMessage[];
    projecting = sourceMessages;
    try {
      projected = await engine.project(messages, {
        systemPrompt: options.systemPrompt,
        tools: options.tools,
        // 压缩目标 = 换段线（70%），不是 100% 悬崖：让聊天会话的占用率始终
        // 远离守卫线，换段防抖设计见 llm/context-overflow.ts（2026-10-05 用户裁决）。
        contextWindowTokens: Math.round(options.model.contextWindow * CONTEXT_ROLL_SHARE),
        reservedOutputTokens: options.reservedOutputTokens,
        fixedInputTokens,
      }, signal, sourceMessages);
    } finally {
      projecting = [];
    }
    if (engine.getState() !== stateBefore) {
      options.onContextCompression?.({
        category: "session_context",
        phase: "start",
        sources: ["history-summary"],
      });
      options.onContextCompression?.({
        category: "session_context",
        phase: "end",
        sources: ["history-summary"],
      });
    }
    return projected;
  };
}

/**
 * 按轮锚定的易变上下文（能力引用、专家团名册等）：放在本轮真实用户消息之前（模型最后读到
 * 的仍是用户请求），之后同一条消息永远带同一块内容——历史前缀逐字节稳定，也不再因为它变了
 * 而把 system 改掉、逐出整个智能体缓存。内容与上一块相同则不重复注入。
 */
export function createTurnContextAnchors(): {
  /** 本轮开始前设置（每轮一次）；undefined 表示本轮没有。 */
  readonly setTurnContext: (content: string | undefined) => void;
  readonly plan: (messages: AgentMessage[]) => BookTruthContextPlan;
} {
  const anchors = new Map<AgentMessage, AgentMessage>();
  let pending: string | undefined;
  let pendingSet = false;
  let lastContent: string | undefined;
  return {
    setTurnContext(content) {
      pending = content?.trim() ? content : undefined;
      pendingSet = true;
    },
    plan(messages) {
      // Native input metadata survives closing/reopening Harness; anchors are
      // reconstructed from the owning user turn instead of a cached Agent.
      let prior: string | undefined;
      for (const message of messages) {
        const content = "bookCapabilityContext" in message && typeof message.bookCapabilityContext === "string" ? message.bookCapabilityContext : undefined;
        if (content && content !== prior && !anchors.has(message)) anchors.set(message, { role: "user", content, timestamp: 0 });
        if (content) prior = content;
      }
      if (prior) lastContent = prior;
      if (pendingSet) {
        const latest = [...messages].reverse().find((message) => message.role === "user");
        if (latest) {
          pendingSet = false;
          if (pending !== undefined && pending !== lastContent) {
            anchors.set(latest, { role: "user", content: pending, timestamp: 0 });
            lastContent = pending;
          }
        }
      }
      if (anchors.size === 0) return { injectedMessages: [], apply: (projected) => projected };
      return {
        injectedMessages: messages.flatMap((message) => anchors.get(message) ?? []),
        apply: (projected) => projected.flatMap((message) => {
          const block = anchors.get(message);
          return block ? [block, message] : [message];
        }),
      };
    },
  };
}

/**
 * 书聊上下文管线：资料包/能力块先定下（算固定开销）→ 压缩历史 → 按锚点放回。
 * 资料包是动态内容，锚在本轮用户消息之前；能力块紧贴用户消息，处在资料包之后。
 */
export function composeBookSessionContext(
  compress: (messages: AgentMessage[], signal?: AbortSignal, fixedInputTokens?: number) => Promise<AgentMessage[]>,
  planners: ReadonlyArray<(messages: AgentMessage[]) => BookTruthContextPlan | Promise<BookTruthContextPlan>>,
): (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]> {
  return async (messages, signal) => {
    const plans: BookTruthContextPlan[] = [];
    for (const planner of planners) plans.push(await planner(messages));
    const fixed = estimateInjectedTokens(plans.flatMap((plan) => plan.injectedMessages));
    const compressed = await compress(messages, signal, fixed);
    // 顺序套用：后套用的插在锚点紧前，所以贴得更近（能力块落在资料包与用户消息之间）。
    return plans.reduce((projected, plan) => plan.apply(projected), compressed);
  };
}
