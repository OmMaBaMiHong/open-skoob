import type { LLMClient, LLMMessage, LLMResponse, OnStreamProgress } from "../llm/provider.js";
import { chatCompletion } from "../llm/provider.js";
import { appendPromptPackGuidance } from "../skills/prompt-pack.js";
import type { Logger } from "../utils/logger.js";
import type { WebResearchPort } from "../utils/web-search.js";

/** 面向作者的执行摘要；只描述真实动作与结果，不包含内部推理。 */
export interface CreationProgressEvent {
  readonly stage: string;
  readonly status: "running" | "done" | "skipped" | "error";
  readonly message: string;
  readonly reusedFrom?: string;
}

export interface AgentContext {
  readonly onThinkingText?: (text: string, blockId: string) => void;
  readonly onExecutionProgress?: (event: CreationProgressEvent) => void;
  readonly onStageText?: (event: { phase: "start" | "delta" | "complete"; stage: string; label?: string; structured?: boolean; text?: string; workflowId?: string; stepId?: string; attempt?: number; requestId?: string; callId?: string; dependencyKey?: string }) => unknown;
  /** Uncommitted formal output, matched to the current stage's generation/input identity. */
  readonly readGenerationDraft?: (stage: string, dependencyKey: string, priorRequestIds?: readonly string[]) => Promise<{ readonly text?: string; readonly phase?: string; readonly structured?: boolean } | null>;
  readonly client: LLMClient;
  readonly model: string;
  readonly projectRoot: string;
  readonly bookId?: string;
  readonly logger?: Logger;
  readonly onStreamProgress?: OnStreamProgress;
  readonly signal?: AbortSignal;
  readonly requestId?: string;
  readonly retryProviderRequest?: boolean;
  readonly webResearch?: WebResearchPort;
}

export function creationThinkingProgress(
  { onThinkingText, onStreamProgress }: Pick<AgentContext, "onThinkingText" | "onStreamProgress">,
  blockId: string,
): OnStreamProgress | undefined {
  if (!onThinkingText) return onStreamProgress;
  return progress => {
    onStreamProgress?.(progress);
    if (progress.reasoningDelta) onThinkingText(progress.reasoningDelta, blockId);
  };
}

export abstract class BaseAgent {
  protected readonly ctx: AgentContext;

  constructor(ctx: AgentContext) {
    this.ctx = ctx;
  }

  protected get log() {
    return this.ctx.logger;
  }

  protected async chat(
    messages: ReadonlyArray<LLMMessage>,
    options?: {
      readonly temperature?: number;
      readonly maxTokens?: number;

    },
  ): Promise<LLMResponse> {
    return chatCompletion(this.ctx.client, this.ctx.model, messages, {
      ...options,
      onStreamProgress: this.ctx.onStreamProgress,
      signal: this.ctx.signal,
    });
  }

  protected async withPromptPackGuidance(basePrompt: string, promptId: string): Promise<string> {
    return appendPromptPackGuidance(basePrompt, {
      promptId,
      projectRoot: this.ctx.projectRoot,
    });
  }

  /** Search with the host's configured web research transport, then use the selected model. */
  protected async chatWithSearch(
    messages: ReadonlyArray<LLMMessage>,
    options?: { readonly temperature?: number; readonly maxTokens?: number },
    sendSearchMessages?: (messages: ReadonlyArray<LLMMessage>, options?: { readonly temperature?: number; readonly maxTokens?: number }) => Promise<LLMResponse>,
  ): Promise<LLMResponse> {
    // Allow the caller to budget optional additions after the original search context is assembled.
    const send = sendSearchMessages ?? ((messages: ReadonlyArray<LLMMessage>) => this.chat(messages, options));
    const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
    if (!lastUserMsg) {
      return send(messages, options);
    }

    const query = lastUserMsg.content.slice(0, 200);
    const signal = this.ctx.signal;
    signal?.throwIfAborted();
    let searchContext: string;
    if (!this.ctx.webResearch) {
      searchContext = "## External Research Unavailable\nNo host web research service is configured; no external sources were consulted. Continue the audit using the supplied project evidence and do not claim external verification.";
    } else {
      try {
        this.log?.info(`[search] Searching: ${query.slice(0, 60)}...`);
        const result = await this.ctx.webResearch.search(query, 3, signal);
        signal?.throwIfAborted();
        if (result.sources.length === 0) {
          searchContext = "## External Research Unavailable\nThe configured search source returned no results; no external sources are available for this audit. Continue using the supplied project evidence and do not claim external verification.";
        } else {
          let fullContent = "";
          let pageRequests = 0;
          let readUnavailable = false;
          try {
            const page = await this.ctx.webResearch.read(result.sources[0]!.url, 4000, signal);
            signal?.throwIfAborted();
            fullContent = page.content;
            pageRequests = page.requests;
          } catch {
            signal?.throwIfAborted();
            readUnavailable = true;
          }

          const { receipt } = result;
          const usage = receipt.usage
            ? Object.entries(receipt.usage).map(([key, value]) => `${key}=${value}`).join(", ")
            : "not reported";
          const pageRequestCount = readUnavailable ? "not reported" : String(pageRequests);
          searchContext = [
            "## Web Search Results",
            `Provider: ${receipt.provider}; authentication: ${receipt.authMode ?? "not reported"}; search HTTP requests: ${receipt.requests}; page-read HTTP requests: ${pageRequestCount}; search usage: ${usage}.`,
            ...result.sources.map((source, index) => `${index + 1}. **${source.title}**\n   ${source.url}\n   ${source.snippet}`),
            ...(fullContent ? [`\n## Full Content (Top Result)\n${fullContent}`] : []),
            ...(readUnavailable ? ["\nThe top result could not be read in full; only the search snippets are available."] : []),
          ].join("\n");
          this.log?.info(`[search] Research completed via ${receipt.provider}; search HTTP requests: ${receipt.requests}; page-read HTTP requests: ${pageRequestCount}.`);
        }
      } catch {
        signal?.throwIfAborted();
        searchContext = "## External Research Unavailable\nThe configured search source could not complete this request; no external sources are available for this audit. Continue using the supplied project evidence and do not claim external verification.";
        this.log?.warn("[search] Configured research source unavailable; continuing without external sources.");
      }
    }

    const augmentedMessages: LLMMessage[] = messages.map((message) =>
      message === lastUserMsg
        ? { ...message, content: `${searchContext}\n\n---\n\n${message.content}` }
        : message,
    );
    return send(augmentedMessages, options);
  }

  abstract get name(): string;
}
