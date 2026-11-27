import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { identityMiddleware, identityOf, membershipForRequest } from "./auth-context.js";
import { registerMcpTaskTools } from "./mcp-task-tools.js";

export const MCP_LIMITS = { concurrentTotal: 32, requestBytes: 16_384, resultBytes: 65_536 } as const;
const queryNotice = "需要有效付费会员，复用现有套餐权益，不新增 MCP 调用次数额度。本工具只查询已有数据，不调用大模型，不消耗模型额度。";
const instructions = "接入需携带已授权账号 Token（Authorization: Bearer）及 X-Skoob-User，服务端验证凭据并查询真实会员资格；客户端自报会员标识无效。当前尚未签发 MCP 专用 Key，模型 API Key 不能代替账号 Token。业务工具需要有效付费会员，复用现有套餐权益，不新增 MCP 总调用次数或独立次数账本。核心能力为 create_novel 写书、deconstruct_novel 拆书、simulate_novel 天衍仿真，复用已有后台任务和用户已配置的模型。受理不等于完成；用 get_novel_task 查询进度、意图确认卡和产物，用 answer_novel_task 在用户或授权应用确认后继续，cancel_novel_task 停止并保留已有成果。模型调用沿用所选服务原有额度校验和结算；换 Key 不会重置同一账号的共享套餐额度。平台内部用户自定义模型 Key 的能力沿用原行为，MCP 不设置或改写模型凭据。榜单和卡片查询不调用模型。服务器容量保护与套餐额度分开，请用 get_account_access 查看会员、授权和用量规则。";
const categorySchema = z.enum(["fiction", "china", "entertainment", "tech", "finance", "world"]);
const limitSchema = z.number().int().min(1).max(50).default(20);
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
type Board = { id: string; name: string; category: string; domain: string; status: string; updatedAt: number; items: unknown[]; home?: string };

function toolError(code: string, message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }] };
}

function toolResult(data: Record<string, unknown>): CallToolResult {
  const text = JSON.stringify(data);
  const result: CallToolResult = { content: [{ type: "text", text }], structuredContent: data };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > MCP_LIMITS.resultBytes) return toolError("RESULT_TOO_LARGE", "结果过大，请缩小查询范围或返回数量。");
  return result;
}

/** Official SDK stateless example adapted to Hono; upstream and MIT notice: third-party/mcp-sdk/. */
export function createMcpRoutes(options: {
  request: (request: Request) => Response | Promise<Response>;
  allowedOrigins: readonly string[];
}) {
  const app = new Hono();
  // shortcut: capacity protection is per process; use shared admission before operating multiple public replicas.
  let active = 0;
  app.use("/mcp", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const origin = c.req.header("origin");
    if (origin && !options.allowedOrigins.includes(origin)) return c.json({ error: { code: "ORIGIN_FORBIDDEN", message: "Origin is not allowed." } }, 403);
    return next();
  });
  app.use("/mcp", bodyLimit({ maxSize: MCP_LIMITS.requestBytes, onError: c => c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "MCP request is too large." } }, 413) }));
  app.use("/mcp", identityMiddleware);
  app.use("/mcp", async (c, next) => {
    const identity = await identityOf(c);
    if (!identity.loggedIn || !identity.userId) {
      c.header("WWW-Authenticate", "Bearer");
      return c.json({ error: { code: "LOGIN_REQUIRED", message: "请携带已授权账号 Token（Authorization: Bearer）及 X-Skoob-User；当前尚未签发 MCP 专用 Key。" } }, 401);
    }
    if (c.req.method !== "POST") return next();
    if (active >= MCP_LIMITS.concurrentTotal) {
      c.header("Retry-After", "1");
      return c.json({ error: { code: "MCP_SERVER_BUSY", message: "服务器当前繁忙，请按 Retry-After 重试。这是容量保护，不代表套餐额度耗尽。" } }, 503);
    }
    active++;
    try { return await next(); }
    finally { active--; }
  });

  app.post("/mcp", async (c) => {
    const parsedBody: unknown = await c.req.json().catch(error => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    if (Array.isArray(parsedBody)) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batch requests are not supported." } }, 400);
    const server = new McpServer({ name: "skoob", version: "0.1.0" }, { instructions });
    const headers = new Headers({ authorization: c.req.header("authorization")!, "X-Skoob-User": (await identityOf(c)).userId! });
    const read = async <T>(path: string, select: (data: T) => Record<string, unknown>): Promise<CallToolResult> => {
      const response = await options.request(new Request(new URL(path, c.req.url), { headers, signal: c.req.raw.signal }));
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: { code?: string } } | null;
        const code = body?.error?.code;
        return toolError(code && /^[A-Z_]{1,64}$/u.test(code) ? code : "QUERY_FAILED", `查询未完成（${response.status}），请检查权限或稍后重试。`);
      }
      return toolResult(select(await response.json() as T));
    };
    const memberQuery = async (query: () => Promise<CallToolResult>): Promise<CallToolResult> => {
      try {
        const membership = await membershipForRequest(c);
        if (membership.stale) return toolError("MEMBERSHIP_UNAVAILABLE", "会员状态暂时无法确认，请稍后重试。");
        if (!membership.isMember) return toolError("MEMBERSHIP_REQUIRED", "MCP 业务查询需要有效的付费会员。授权 Token 仅证明账号身份，请开通或续费会员后重试。");
        return await query();
      } catch {
        return toolError("QUERY_UNAVAILABLE", "查询服务暂时不可用，请稍后重试。");
      }
    };

    server.registerTool("get_account_access", {
      description: "查询本账号会员资格、接入凭据类型、现有套餐用量规则及服务器容量限制。无需付费会员，不调用大模型，不消耗模型额度；不新增 MCP 调用次数账本，会员到期后仍可查询。当前尚未签发 MCP 专用 Key。", inputSchema: {}, annotations,
    }, async () => {
      try {
        const membership = await membershipForRequest(c);
        return toolResult({
          membership,
          authorization: { credentialType: "account_access_token", authorizationHeader: "Bearer", userIdHeader: "X-Skoob-User", dedicatedMcpKeyIssued: false, businessRequiresPaidMember: true },
          usagePolicy: { entitlementSource: "existing_membership_plan", separateMcpCallQuota: false, currentToolsInvokeModels: true, queryToolsInvokeModels: false, modelUsageSource: "existing_user_model_settings_and_service_billing", futureModelUsageSource: "existing_model_key_and_subscription_limits", switchingKeyResetsSharedPlanQuota: false },
          limits: MCP_LIMITS,
          limitsPurpose: "server_capacity_protection_only",
        });
      } catch { return toolError("MEMBERSHIP_UNAVAILABLE", "会员状态暂时无法确认，请稍后重试。"); }
    });
    server.registerTool("list_hotboards", {
      description: `${queryNotice}列出已有快照的榜单目录，不触发采集，不返回榜单正文。`,
      inputSchema: { category: categorySchema.optional() }, annotations,
    }, async ({ category }) => memberQuery(() => read<{ categories: unknown[]; boards: Board[] }>(
      `/api/v1/tianmo/hotboard/boards${category ? `?category=${category}` : ""}`,
      data => ({ categories: data.categories, boards: data.boards.slice(0, 100).map(({ id, name, category, domain, status, updatedAt, home }) => ({ id, name, category, domain, status, updatedAt, home })) }),
    )));
    server.registerTool("get_hotboard", {
      description: `${queryNotice}读取一个榜单的已存快照，最多返回 50 条，不触发实时采集。`,
      inputSchema: { boardId: z.string().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/u), limit: limitSchema }, annotations,
    }, async ({ boardId, limit }) => memberQuery(() => read<{ board: Board }>(
      `/api/v1/tianmo/hotboard/boards/${encodeURIComponent(boardId)}`,
      ({ board: { id, name, category, domain, status, updatedAt, home, items } }) => ({ board: { id, name, category, domain, status, updatedAt, home, items: items.slice(0, limit) } }),
    )));
    server.registerTool("search_hotboards", {
      description: `${queryNotice}在已有榜单快照中搜索关键词，最多返回 50 条，不触发采集。`,
      inputSchema: { keyword: z.string().trim().min(1).max(100), limit: limitSchema }, annotations,
    }, async ({ keyword, limit }) => memberQuery(() => read<{ keywords: string[]; matches: unknown[] }>(
      `/api/v1/tianmo/hotboard/search?${new URLSearchParams({ keyword, limit: String(limit) })}`,
      data => ({ keywords: data.keywords, matches: data.matches.slice(0, limit) }),
    )));
    server.registerTool("list_brainstorm_cards", {
      description: `${queryNotice}分页查询已有公开脑洞卡摘要，最多返回 50 张，不生成新卡片。`,
      inputSchema: { limit: limitSchema, after: z.string().min(1).max(128).optional() }, annotations,
    }, async ({ limit, after }) => memberQuery(() => read<{ cards: Array<Record<string, unknown>>; nextCursor: string | null }>(
      `/api/v1/tianmo/brainstorm/cards?${new URLSearchParams({ limit: String(limit), summary: "1", ...(after ? { after } : {}) })}`,
      data => ({ cards: data.cards.slice(0, limit).map(({ id, title, synopsis, genre, coreConflict, protagonist, premise, imageUrl, createdAt }) => ({ id, title, synopsis, genre, coreConflict, protagonist, premise, imageUrl, createdAt })), nextCursor: data.nextCursor }),
    )));

    server.registerTool("get_character_dossier", {
      description: `${queryNotice}查询指定作品的人物当前档案、同源图库、关系、事件和章节证据。已知Agent UID时传入agentUid，改名或同名后仍定位同一人物；原图地址读取时签名，不生成媒体。`,
      inputSchema: { slug: z.string().trim().min(1), name: z.string().trim().min(1), agentUid: z.string().trim().min(1).optional() }, annotations,
    }, async ({ slug, name, agentUid }) => memberQuery(() => read<Record<string, unknown>>(
      `/api/v1/tianwang-library/kb/${encodeURIComponent(slug)}/character/${encodeURIComponent(name)}${agentUid ? `?${new URLSearchParams({ agentUid })}` : ""}`,
      data => data,
    )));
    server.registerTool("get_agent_profile", {
      description: `${queryNotice}按原Agent UID查询当前PG档案与统一图库，返回可读取的图片原件、旧头像和音色引用。沿用原人物访问权限，不复制人物或触发生成。`,
      inputSchema: { agentUid: z.string().trim().min(1) }, annotations,
    }, async ({ agentUid }) => memberQuery(() => read<{ agent: Record<string, unknown> }>(
      `/api/v1/tianyan/agents/${encodeURIComponent(agentUid)}`,
      data => ({ agent: data.agent }),
    )));

    registerMcpTaskTools(server, {
      ownerId: (await identityOf(c)).userId!, member: memberQuery, result: toolResult, error: toolError,
      request: async (path, init = {}) => {
        const delegatedHeaders = new Headers(headers);
        new Headers(init.headers).forEach((value, name) => delegatedHeaders.set(name, value));
        return options.request(new Request(new URL(path, c.req.url), { ...init, headers: delegatedHeaders, signal: c.req.raw.signal }));
      },
    });

    // Adapted from simpleStatelessStreamableHttp.ts: a fresh server/transport for every request.
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw, { parsedBody });
    } finally { await server.close(); }
  });
  app.all("/mcp", c => { c.header("Allow", "POST"); return c.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed." } }, 405); });
  app.onError((error, c) => {
    if (error instanceof HTTPException) return c.json({ error: { code: "MCP_UNAVAILABLE", message: error.message } }, error.status);
    return c.json({ error: { code: "MCP_UNAVAILABLE", message: "MCP 服务暂时不可用，请稍后重试。" } }, 503);
  });
  return app;
}
