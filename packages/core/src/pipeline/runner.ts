import { AsyncLocalStorage } from "node:async_hooks";
import type { LLMClient, OnStreamProgress } from "../llm/provider.js";
import { createLLMClient } from "../llm/provider.js";
import { resolveOverrideConfig, overrideClientCacheKey } from "../llm/override-resolver.js";
import type { Logger } from "../utils/logger.js";
import type { WebResearchPort } from "../utils/web-search.js";
import type { LLMConfig, AgentLLMOverride } from "../models/project.js";
import type { AgentContext } from "../agents/base.js";

/*
 * 章节写作只走创作流程（creation-loop）。这里只剩给短篇/剧本/分镜/影视/剧场
 * 这些工具造智能体上下文：按用途路由模型，并把当前操作的取消信号带进去。
 */
export interface PipelineConfig {
  readonly client: LLMClient;
  readonly model: string;
  readonly projectRoot: string;
  readonly defaultLLMConfig?: LLMConfig;
  readonly modelOverrides?: Record<string, string | AgentLLMOverride>;
  /**
   * 当前调用者的 serviceKey → apiKey 平表。模型路由指向另一家服务商时
   * 从这里取 key；runner 同步构造 agent 上下文，不能自己 await secrets 文件。
   */
  readonly serviceApiKeys?: Readonly<Record<string, string>>;
  readonly logger?: Logger;
  readonly onStreamProgress?: OnStreamProgress;
  readonly webResearch?: WebResearchPort;
}

export class PipelineRunner {
  private readonly config: PipelineConfig;
  private readonly agentClients = new Map<string, LLMClient>();
  private readonly operationContext = new AsyncLocalStorage<{ readonly signal?: AbortSignal }>();

  constructor(config: PipelineConfig) {
    this.config = config;
  }

  async runWithAbortSignal<T>(
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    return this.operationContext.run({ signal }, async () => {
      signal?.throwIfAborted();
      return task();
    });
  }

  private currentAbortSignal(): AbortSignal | undefined {
    return this.operationContext.getStore()?.signal;
  }

  private resolveOverride(agentName: string): { model: string; client: LLMClient } {
    const override = this.config.modelOverrides?.[agentName];
    const base = this.config.defaultLLMConfig;
    if (!override || !base) {
      return {
        model: typeof override === "string" ? override : override?.model ?? this.config.model,
        client: this.config.client,
      };
    }
    // 三种路由形态（只换 model / 换服务商 / 手写端点）统一在 resolveOverrideConfig 里解释。
    const resolved = resolveOverrideConfig(base, override, { serviceApiKeys: this.config.serviceApiKeys });
    if (!resolved.config) return { model: resolved.model, client: this.config.client };
    const cacheKey = overrideClientCacheKey(resolved.config);
    let client = this.agentClients.get(cacheKey);
    if (!client) {
      client = createLLMClient(resolved.config);
      this.agentClients.set(cacheKey, client);
    }
    return { model: resolved.model, client };
  }

  public createAgentContext(agent: string, bookId?: string): AgentContext {
    const { model, client } = this.resolveOverride(agent);
    return {
      client,
      model,
      projectRoot: this.config.projectRoot,
      bookId,
      logger: this.config.logger?.child(agent),
      onStreamProgress: this.config.onStreamProgress,
      signal: this.currentAbortSignal(),
      webResearch: this.config.webResearch,
    };
  }
}
