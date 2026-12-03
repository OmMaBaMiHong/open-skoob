import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { normalizeContext, type TranscriptContext } from "@earendil-works/pi-ai";
import { createGeneralContextTransform } from "../interaction/general-context.js";
import type { GeneralContextCompaction } from "../interaction/general-context.js";
import { withLlmCallScope } from "../../llm/call-log.js";
import { withMechanicalThinkingPolicy } from "../../llm/thinking-policy.js";

/**
 * 执行器上下文装配（治理 P3-1 统一组件）：委托执行器与联合审校共用的
 * 「压缩变换 + 投影闭包」唯一装配点。压缩摘要走与会话同一把 streamFn
 * （计费/账务同源）；提交记录统一为 `skoob_context_compaction` 会话条目。
 * 通用 agent 的 turn→context→project 三段链是另一条策略，不经此处。
 */
export function createExecutorContextTransform(options: {
  /** 只需要 contextWindow；传运行时已解析的模型对象即可。 */
  readonly model: { readonly contextWindow: number };
  readonly systemPrompt: string;
  readonly tools: readonly unknown[];
  readonly reservedOutputTokens: number;
  readonly initialCompaction?: GeneralContextCompaction;
  readonly summarySystemPrompt: string;
  /** 压缩摘要调用绑定的模型（与 agent 主会话同一把 streamFn 同一模型）。 */
  readonly streamModel: unknown;
  /** streamFn 在调用侧已绑定/校验过自己的签名约束；返回 pi 事件流或其 Promise。 */
  readonly stream: (model: never, context: TranscriptContext, options: { signal?: AbortSignal; maxTokens?: number }) => { result: () => Promise<{ stopReason: string; content: ReadonlyArray<{ type: string; text?: string }> }> } | Promise<{ result: () => Promise<{ stopReason: string; content: ReadonlyArray<{ type: string; text?: string }> }> }>;
  readonly commit: (record: GeneralContextCompaction) => Promise<void>;
}): (messages: readonly AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]> {
  const contextTransform = createGeneralContextTransform({
    initial: options.initialCompaction,
    summarySystemPrompt: options.summarySystemPrompt,
    summarize: async (summary, signal) => {
      const answer = await withLlmCallScope({ node: "context.summary", stage: "context.summary" }, () =>
        withMechanicalThinkingPolicy("context.summary", async () => (await options.stream(options.streamModel as never, normalizeContext({
          systemPrompt: options.summarySystemPrompt,
          messages: [{ role: "user", content: JSON.stringify(summary), timestamp: Date.now() }],
        }), { signal })).result()));
      if (answer.stopReason !== "stop") throw new Error("CONTEXT_SUMMARY_INCOMPLETE");
      return answer.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map(part => part.text)
        .join("\n");
    },
    commit: async record => options.commit(record),
  });
  return (messages, signal) => contextTransform.project(messages as AgentMessage[], {
    systemPrompt: options.systemPrompt,
    tools: options.tools as never,
    contextWindowTokens: options.model.contextWindow,
    reservedOutputTokens: options.reservedOutputTokens,
  }, signal);
}
