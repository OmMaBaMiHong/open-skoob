/** Agent adapters for Skoob's native oh-my-pi web search and URL read tools. */
import { Type } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { NATIVE_SEARCH_PROVIDERS } from "./native-web/config.js";
import { runNativeWeb } from "./native-web/runner.js";
import { getTianmoSettings } from "./tianmo-settings.js";
import type { WebResearchPort } from "@skoob/core";

function textResult(text: string, details: unknown): AgentToolResult<unknown> {
  return { content: [{ type: "text", text }], details };
}

function failed(kind: "web_search" | "web_page", message: string): AgentToolResult<unknown> {
  return textResult(message, { kind, status: "failed" });
}

function isNativeProvider(provider: string): boolean {
  return (NATIVE_SEARCH_PROVIDERS as readonly string[]).includes(provider);
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function nativeError(result: { details: Record<string, unknown> }): boolean {
  return typeof result.details.error === "string" && result.details.error.length > 0;
}

function searchFailure(cause: unknown): AgentToolResult<unknown> {
  const error = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  const message = /429|rate.?limit|too many requests/i.test(error) ? "搜索服务达到请求限额，请稍后重试。"
    : /timeout|timed out|deadline/i.test(error) ? "搜索服务响应超时，请稍后重试。"
    : /401|403|unauthori[sz]ed|forbidden/i.test(error) ? "搜索服务拒绝访问，请检查当前来源的授权。"
    : /unavailable|credential|api.?key|not configured/i.test(error) ? "当前搜索来源缺少可用授权或配置，请在平台联网设置中检查。"
    : "原生搜索服务未能完成请求，请稍后重试或检查服务配置。";
  return failed("web_search", `搜索失败：${message}`);
}

/** Shared host adapter for Core audits and Studio's interactive web tools. */
export function createWebResearchPort(): WebResearchPort {
  return {
    async search(query, maxResults, signal) {
      signal?.throwIfAborted();
      const settings = await getTianmoSettings();
      signal?.throwIfAborted();
      const provider = settings.searchProvider.trim().toLowerCase();
      if (["baidu", "bing", "bocha"].includes(provider) || !isNativeProvider(provider)) {
        throw new Error("The configured web research source is unavailable.");
      }

      const result = await runNativeWeb({
        operation: "search",
        value: query,
        count: Math.min(Math.max(Math.trunc(maxResults), 1), 10),
        provider,
        ...(settings.searchApiKey ? { apiKey: settings.searchApiKey } : {}),
      }, signal);
      signal?.throwIfAborted();
      if (nativeError(result)) throw new Error("The configured web research source is unavailable.");

      const response = result.details.response;
      const native = response && typeof response === "object" ? response as Record<string, unknown> : undefined;
      const rows = native?.sources;
      if (!Array.isArray(rows)) throw new Error("The configured web research source returned no result record.");
      const sources = rows.flatMap((row) => {
        if (!row || typeof row !== "object") return [];
        const source = row as Record<string, unknown>;
        if (typeof source.url !== "string" || typeof source.title !== "string") return [];
        return [{ title: source.title, url: source.url, snippet: typeof source.snippet === "string" ? source.snippet : "" }];
      });
      const rawUsage = native?.usage && typeof native.usage === "object" ? native.usage as Record<string, unknown> : undefined;
      const usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number; searchRequests?: number } = {};
      for (const key of ["inputTokens", "outputTokens", "totalTokens", "searchRequests"] as const) {
        const value = rawUsage?.[key];
        if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) usage[key] = value;
      }
      const authMode = typeof native?.authMode === "string"
        && ["api_key", "oauth", "anonymous", "keyless"].includes(native.authMode) ? native.authMode : undefined;
      return {
        sources,
        receipt: {
          provider: typeof native?.provider === "string" && isNativeProvider(native.provider) ? native.provider : provider,
          requests: result.requests,
          ...(authMode ? { authMode } : {}),
          ...(Object.keys(usage).length ? { usage } : {}),
        },
      };
    },
    async read(url, maxChars, signal) {
      signal?.throwIfAborted();
      if (!isHttpUrl(url)) throw new Error("Only public HTTP(S) URLs can be read.");
      const result = await runNativeWeb({ operation: "read", value: url, provider: "public" }, signal);
      signal?.throwIfAborted();
      if (nativeError(result) || result.details.method === "failed") {
        throw new Error("The selected web page could not be read.");
      }
      const content = result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
      return { content: content.slice(0, Math.max(0, maxChars)), requests: result.requests };
    },
  };
}

export function createWebSearchTools(): ReadonlyArray<AgentTool> {
  return [
    {
      name: "web_search",
      description:
        "联网搜索：按关键词搜网页，返回原生搜索内容、标题与链接。"
        + "用户聊到新闻热点、现实题材、人物/事件背景，或创作需要事实参考时用。"
        + "拿到结果后如需深读某条，用 fetch_url 抓正文。",
      label: "Web Search",
      parameters: Type.Object({
        query: Type.String({ description: "搜索关键词（中英文皆可，越具体越好）。" }),
        count: Type.Optional(Type.Number({ description: "返回条数，默认 6，最多 10。" })),
      }),
      async execute(_toolCallId: string, params: unknown, signal?: AbortSignal): Promise<AgentToolResult<unknown>> {
        signal?.throwIfAborted();
        const input = params as { query?: unknown; count?: unknown };
        const query = typeof input?.query === "string" ? input.query.trim() : "";
        if (!query) return failed("web_search", "搜索词不能为空。");

        const rawCount = input.count === undefined ? 6 : input.count;
        if (typeof rawCount !== "number" || !Number.isFinite(rawCount)) {
          return failed("web_search", "搜索条数必须是有限数字。");
        }
        const count = Math.min(Math.max(Math.trunc(rawCount), 1), 10);

        try {
          const settings = await getTianmoSettings();
          signal?.throwIfAborted();
          const provider = settings.searchProvider.trim().toLowerCase();
          if (["baidu", "bing", "bocha"].includes(provider)) {
            return failed("web_search", `搜索配置中的“${provider}”服务已移除，请改选原生搜索服务。`);
          }
          if (!isNativeProvider(provider)) {
            return failed("web_search", "搜索服务配置无效，请在平台设置中选择原生搜索服务。");
          }

          const result = await runNativeWeb({
            operation: "search",
            value: query,
            count,
            provider,
            ...(settings.searchApiKey ? { apiKey: settings.searchApiKey } : {}),
          }, signal);
          signal?.throwIfAborted();
          if (nativeError(result)) {
            return searchFailure(result.details.error);
          }

          const response = result.details.response;
          const sources = response && typeof response === "object"
            ? (response as { sources?: unknown }).sources
            : undefined;
          if (!Array.isArray(sources)) {
            return failed("web_search", "搜索失败：原生搜索服务未返回有效结果，请稍后重试。");
          }
          const native = response as Record<string, unknown>;
          const usage: Record<string, number> = {};
          if (native.usage && typeof native.usage === "object") {
            for (const key of ["inputTokens", "outputTokens", "totalTokens", "searchRequests"]) {
              const value = (native.usage as Record<string, unknown>)[key];
              if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) usage[key] = value;
            }
          }
          const authMode = typeof native.authMode === "string"
            && ["api_key", "oauth", "anonymous", "keyless"].includes(native.authMode) ? native.authMode : undefined;
          return {
            content: result.content,
            details: { kind: "web_search", status: "completed", resultCount: sources.length,
              provider: typeof native.provider === "string" && isNativeProvider(native.provider) ? native.provider : provider,
              httpRequests: result.requests,
              ...(authMode ? { authMode } : {}), ...(Object.keys(usage).length ? { usage } : {}),
            },
          };
        } catch (cause) {
          signal?.throwIfAborted();
          return searchFailure(cause);
        }
      },
    },
    {
      name: "fetch_url",
      description:
        "抓取网页正文：给定公开 HTTP(S) URL，返回原生网页读取工具提供的正文与 Markdown。"
        + "配合 web_search 使用——先搜到链接，再抓正文深读。",
      label: "Fetch Web Page",
      parameters: Type.Object({
        url: Type.String({ description: "要抓取的网页 URL（http/https）。" }),
      }),
      async execute(_toolCallId: string, params: unknown, signal?: AbortSignal): Promise<AgentToolResult<unknown>> {
        signal?.throwIfAborted();
        const input = params as { url?: unknown };
        const url = typeof input?.url === "string" ? input.url.trim() : "";
        if (!isHttpUrl(url)) return failed("web_page", "URL 必须是有效的 http(s) 网页地址。");

        try {
          const result = await runNativeWeb({ operation: "read", value: url, provider: "public" }, signal);
          signal?.throwIfAborted();
          if (nativeError(result) || result.details.method === "failed") {
            return failed("web_page", "抓取失败：原生网页读取未能完成，请确认页面可公开访问后重试。");
          }
          const returnedChars = result.content.reduce((total, block) =>
            total + (block.type === "text" ? block.text.length : 0), 0);
          return {
            content: result.content,
            details: { kind: "web_page", status: "completed", returnedChars },
          };
        } catch {
          signal?.throwIfAborted();
          return failed("web_page", "抓取失败：原生网页读取请求未完成，请确认页面可公开访问后重试。");
        }
      },
    },
  ];
}
