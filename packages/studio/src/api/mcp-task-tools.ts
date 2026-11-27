import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ModelRefSchema, type AgentMessageInput } from "@skoob/core/general-agent";
import { z } from "zod";

const id = z.string().trim().min(1).max(256).refine(value => !/[\\/]/u.test(value) && ![".", ".."].includes(value));
const requestId = id.refine(value => value.length <= 200);
const taskNotice = "需要有效付费会员，复用现有业务权益和用户已配置的模型，不新增 MCP 次数。模型消耗按所选服务原有规则结算。返回任务受理状态，不能当成已完成；写书意图必须确认。";
const base = "/api/v1/general-agent";
class ApiFailure extends Error {
  constructor(readonly code: string, readonly status: number) { super(`请求未完成（${status}），请检查任务、授权或模型配置。`); }
}

/** MCP only translates inputs; the existing routes own identity, jobs, approvals and models. */
export function registerMcpTaskTools(server: McpServer, deps: {
  request: (path: string, init?: RequestInit) => Promise<Response>;
  member: (work: () => Promise<CallToolResult>) => Promise<CallToolResult>;
  result: (data: Record<string, unknown>) => CallToolResult;
  error: (code: string, message: string) => CallToolResult;
  ownerId: string;
}) {
  const api = async <T = Record<string, unknown>>(path: string, body?: unknown): Promise<T> => {
    const response = await deps.request(path, body === undefined ? undefined : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const value = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok) {
      const code = typeof value?.error === "string" ? value.error : (value?.error as { code?: unknown } | undefined)?.code;
      throw new ApiFailure(typeof code === "string" && /^[A-Z_]{1,64}$/u.test(code) ? code : "TASK_REQUEST_FAILED", response.status);
    }
    if (!value || typeof value !== "object") throw new ApiFailure("TASK_RESPONSE_INVALID", 502);
    return value as T;
  };
  function register<S extends z.ZodRawShape>(name: string, description: string, schema: S,
    work: (args: z.infer<z.ZodObject<S>>) => Promise<Record<string, unknown>>, memberOnly = true, readOnly = false) {
    server.registerTool(name, { description, inputSchema: z.object(schema).strict(),
      annotations: { readOnlyHint: readOnly, destructiveHint: false, idempotentHint: readOnly, openWorldHint: false } }, async args => {
      const invoke = async () => {
        try { return deps.result(await work(args as z.infer<z.ZodObject<S>>)); }
        catch (error) { return deps.error(error instanceof ApiFailure ? error.code : "TASK_UNAVAILABLE", error instanceof ApiFailure ? error.message : "任务暂时不可用，已保存的内容仍然保留。"); }
      };
      return memberOnly ? deps.member(invoke) : invoke();
    });
  }
  const queue = async (clientRequestId: string, model: AgentMessageInput["model"], text: string,
    strategy: "fast" | "simulate", refs: AgentMessageInput["capabilityRefs"] = []) => {
    const { sessionId } = await api<{ sessionId: string }>(`${base}/sessions`, { clientRequestId: `mcp:${clientRequestId}` });
    const receipt = await api(`${base}/sessions/${encodeURIComponent(sessionId)}/messages`, {
      sessionId, messageId: `mcp:${clientRequestId}`, parts: [{ type: "text", text }], model,
      selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: refs, creationStrategy: strategy,
    } satisfies AgentMessageInput);
    return { ...receipt, sessionId, statusMeaning: "accepted_not_completed" };
  };

  register("create_novel", taskNotice + "启动长篇六师创作或完整短篇生成，后续用 get_novel_task 读取意图卡，并在用户或其授权应用确认后用 answer_novel_task 回答。strategy=simulate 启用天衍推演。model 仅引用账号已配置的服务和模型。重复请求沿用同一个 clientRequestId。",
    { clientRequestId: requestId, model: ModelRefSchema, instruction: z.string().trim().min(1).max(20000), kind: z.enum(["long", "short"]), strategy: z.enum(["fast", "simulate"]).default("fast") },
    args => queue(args.clientRequestId, args.model, `请使用现有${args.kind === "long" ? "长篇六师创作" : "完整短篇小说生成"}工具，生成创作意图卡，等待用户确认后再启动。创作要求：\n${args.instruction}`, args.strategy));

  register("deconstruct_novel", taskNotice + "拆解已登记小说母本，复用七师分析、图谱和结构化成果。sourceId 必须是本人或有权使用的原文来源；原文与已有成果保留。任务可在 get_novel_task 中查进度、报告和引用。",
    { clientRequestId: requestId, model: ModelRefSchema, sourceId: id, mode: z.enum(["start", "resume"]).default("start"), instruction: z.string().trim().min(1).max(4000).default("拆解这本小说，分析结构、人物、冲突、伏笔和写作方法。") },
    args => queue(args.clientRequestId, args.model, `请调用现有 ${args.mode === "resume" ? "tianwang_resume_deconstruction 从已有断点继续拆解" : "tianwang_deconstruct_source 拆解"}当前绑定的母本，复用其真实编号与版本，不重新导入或覆盖原文。要求：\n${args.instruction}`, "fast", [{ kind: "source", id: args.sourceId }]));

  register("simulate_novel", taskNotice + "对有编辑权限的作品执行独立天衍角色与剧情推演，使用已有角色、关系和世界设定。需要现有仿真权益。通过 get_novel_task 读取真实推演摘要。",
    { clientRequestId: requestId, model: ModelRefSchema, bookId: id, direction: z.string().trim().min(1).max(4000), rounds: z.number().int().min(1).max(18).optional() },
    args => queue(args.clientRequestId, args.model, `请调用 novel_simulate 对这本作品执行独立仿真，不创建新小说。参数：${JSON.stringify({ bookId: args.bookId, direction: args.direction, rounds: args.rounds })}`, "simulate"));

  register("get_novel_task", "读取本人写书、拆书或仿真任务的状态、最近消息、待确认问题与产物。账号有效即可；会员到期仍可查看本人任务。不会发起模型调用。",
    { sessionId: id }, async ({ sessionId }) => {
      const data = await api<{ sessionId: string; cursor: number; runs: Array<{ id: string; status: string; summary: string; cancelRequested: boolean }>; messages: Array<{ messageId: string; state: string; parts: Array<{ type: string; text?: string }> }>; events: Array<{ runId: string; type: string; payload: Record<string, unknown> }>; artifacts: unknown[] }>(`${base}/sessions/${encodeURIComponent(sessionId)}`);
      const question = data.events.filter(event => event.type === "question").at(-1);
      const run = data.runs.find(run => run.id === question?.runId);
      const response = data.events.filter(event => event.type === "message" && event.payload.role === "assistant").at(-1);
      const text = (response?.payload.parts as Array<{ type: string; text?: string }> | undefined)?.filter(part => part.type === "text").map(part => part.text ?? "").join("\n") ?? "";
      return { sessionId: data.sessionId, cursor: data.cursor, runs: data.runs.map(run => ({ ...run, summary: run.summary.slice(0, 1000) })),
        messages: data.messages.slice(-3).map(message => ({ messageId: message.messageId, state: message.state, text: message.parts.filter(part => part.type === "text").map(part => part.text ?? "").join("\n").slice(0, 2000) })),
        response: { text: text.slice(0, 4000), truncated: text.length > 4000 },
        results: data.events.filter(event => event.type === "tool").slice(-3).map(({ runId, payload }) => ({ runId, name: payload.name, status: payload.status,
          summary: typeof payload.summary === "string" ? payload.summary.slice(0, 2000) : "", artifacts: payload.artifacts, destination: payload.destination })),
        artifacts: data.artifacts.slice(-20), question: question && !["answered", "closed"].includes(String(question.payload.state)) && run && !run.cancelRequested && ["queued", "running", "waiting_user"].includes(run.status)
          ? { ...question.payload, runId: question.runId, state: "pending" } : null };
    }, false, true);

  register("answer_novel_task", taskNotice + "回答本人任务的当前确认卡，使用 get_novel_task 返回的 questionId/revision。selectedOption=0 表示确认现有选项；必须先获得用户或其授权应用确认，不能自行改写已确认模型或策略。messageId 用于重复回答去重。",
    { sessionId: id, runId: id, questionId: id, revision: z.number().int().positive(), messageId: id, model: ModelRefSchema,
      strategy: z.enum(["fast", "simulate"]), answer: z.string().trim().min(1).max(4000), selectedOption: z.number().int().nonnegative().optional() },
    async args => {
      const snapshot = await api<{ messages: AgentMessageInput[] }>(`${base}/sessions/${encodeURIComponent(args.sessionId)}`);
      const previous = snapshot.messages.at(-1);
      if (!previous) throw new ApiFailure("TASK_INPUT_NOT_FOUND", 409);
      return { ...await api(`${base}/runs/${encodeURIComponent(args.runId)}/answer`, {
      questionId: args.questionId, revision: args.revision, selectedOption: args.selectedOption,
      input: { sessionId: args.sessionId, messageId: args.messageId, model: args.model, parts: [{ type: "text", text: args.answer }],
        selectedSkillAssetIds: previous.selectedSkillAssetIds, selectedAgentAssetIds: previous.selectedAgentAssetIds, capabilityRefs: previous.capabilityRefs,
        creationMode: previous.creationMode, officialPersonaId: previous.officialPersonaId, creationStrategy: args.strategy } satisfies AgentMessageInput,
      }), sessionId: args.sessionId };
    });

  register("cancel_novel_task", "停止本人的写书、拆书或仿真任务，已有正文、成果和断点保留。账号有效即可；停止请求先登记，再等待执行器退出。", { runId: id },
    args => api(`${base}/runs/${encodeURIComponent(args.runId)}/cancel`, {}), false);

  register("list_models", "列出本账号已配置服务的可选模型 ID，供写书、拆书、仿真选择；不返回模型 Key，也不修改平台或用户模型配置。", {},
    () => api("/api/v1/services/models"), true, true);
  register("list_novel_sources", "分页列出本人已登记小说原文来源及章节数，供 deconstruct_novel 引用。默认20项、最多50项，使用 after/nextCursor 翻页；不会返回其他账号的私有来源或原文路径。", { limit: z.number().int().min(1).max(50).default(20), after: id.optional() }, async args => {
    const params = new URLSearchParams({ owned: "1", limit: String(args.limit) });
    if (args.after) params.set("after", args.after);
    const data = await api<{ sources: Array<{ sourceId: string; ownerUserId: string | null; title: string; author: string; chapterCount: number; state: string }>; nextCursor: string | null }>(`/api/v1/tianwang/sources?${params}`);
    return { sources: data.sources.filter(source => source.ownerUserId === deps.ownerId).map(({ sourceId, title, author, chapterCount, state }) => ({ sourceId, title, author, chapterCount, state })), nextCursor: data.nextCursor };
  }, true, true);

  register("get_creation_workflow", "读取有权访问作品的当前长篇创作步骤和产出；待审阅步骤按现有工作台确认流程处理。", { bookId: id },
    args => api(`/api/v1/books/${encodeURIComponent(args.bookId)}/creation-loop`), false, true);
  register("pause_creation", "暂停有编辑权限作品的长篇创作，保留已确认正文和断点；不消耗模型额度。", { bookId: id, loopId: id },
    args => api(`/api/v1/books/${encodeURIComponent(args.bookId)}/creation-loop/pause`, { loopId: args.loopId }), false);
  register("resume_creation", taskNotice + "从已有断点恢复有编辑权限作品的长篇创作，沿用已确认模型、策略和现有权益。", { bookId: id, loopId: id },
    args => api(`/api/v1/books/${encodeURIComponent(args.bookId)}/creation-loop/resume`, { loopId: args.loopId }));

}
