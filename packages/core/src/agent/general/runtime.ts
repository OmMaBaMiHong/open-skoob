import { runRuntimeSession, type PreparedRuntimeSession, type RuntimeDomainTurn } from "../runtime/loop.js";
import { type Agent, type AgentMessage, type AgentOptions, type AgentEvent } from "@earendil-works/pi-agent-core";
import type { Api, Model, AssistantMessage, UserMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { decideToolPolicy, type GeneralToolEffect } from "./policy.js";
import type { GeneralCapability } from "./tools.js";
import { GeneralAgentError } from "../../db/general-agent-events.js";
import { createToolScheduler } from "../interaction/tool-scheduler.js";
import { ToolCallLoopGuard } from "../interaction/tool-call-loop-guard.js";
import type { GeneralContextBudget } from "../interaction/general-context.js";
import { generalExecutionMessages, generalHasArtifactDelivery, generalToolOutcome, generalUserActionFailure } from "../interaction/execution-outcome.js";
import { continuedAssistantText, runtimeSystemUpdate } from "../runtime/transcript.js";
import { preserveSystemMessages } from "@skoob/memory/context";
import { createTurnContextAnchors, estimateInjectedTokens } from "../book-history-compression.js";

export interface GeneralTurnContext {
  systemPrompt: string; capabilities: GeneralCapability[]; transformContext?: AgentOptions["transformContext"];
  speaker?: { id: string; name: string };
  /** Fresh host-read business facts placed beside this turn's user request, never persisted as user speech. */
  turnContext?: string;
  /** A server-selected domain action. The durable worker executes this tool without an assistant turn. */
  directTool?: { name: string; args: Record<string, unknown> };
  /** Context/model policy from the bound business, never another session runner. */
  domain?: RuntimeDomainTurn;
  /** Invoked by the durable worker only after the original receipt is committed. */
  onToolResultPersisted?: (message: ToolResultMessage) => void | Promise<void>;
  /** Read the bound task's deliverables when the model is about to return a final reply. */
  pendingDelivery?: () => Promise<string | undefined>;
}
export interface GeneralRuntimeConfig {
  actorId: string;
  sessionId: string;
  model: Model<Api>;
  apiKey?: string;
  history: AgentMessage[];
  input?: UserMessage;
  streamFn: NonNullable<AgentOptions["streamFn"]>;
  /** Refreshes materials, subscribed Skill versions and host permissions every model turn. */
  prepareTurn: () => Promise<GeneralTurnContext>;
  authorizedEffects: () => Promise<GeneralToolEffect[]>;
  beforeToolCall?: AgentOptions["beforeToolCall"];
  afterToolCall?: AgentOptions["afterToolCall"];
  onEvent?: (event: AgentEvent, signal: AbortSignal) => void | Promise<void>;
  onReady?: (agent: Agent) => void | Promise<void>;
  signal?: AbortSignal;
  maxTurns?: number;
  /** Model turns already committed for this run; previous runs do not consume this budget. */
  completedTurns?: number;
  /** Host-owned durable evidence arriving from explicit domain actions, before business compression. */
  refreshHistory?: AgentOptions["transformContext"];
  transformContext?: AgentOptions["transformContext"];
  /** Host-selected, persisted pilot version. Existing sessions stay sequential. */
  interactionEnabled?: boolean;
  maxOutputTokens?: number;
  projectContext?: (messages: AgentMessage[], budget: GeneralContextBudget, signal?: AbortSignal, sourceMessages?: AgentMessage[]) => Promise<AgentMessage[]>;
}

/** General conversations run on the same native Agent as book and workflow sessions. */
export async function runGeneralAgentSession(config: GeneralRuntimeConfig) {
  return runRuntimeSession(() => prepareGeneralAgentSession(config));
}

/** Prepared only: canonical history, receipts and cancellation remain host-owned. */
export async function prepareGeneralAgentSession(config: GeneralRuntimeConfig): Promise<PreparedRuntimeSession<{
  responseText: string; messages: AgentMessage[]; errorMessage?: string;
}>> {
  let turn = await config.prepareTurn();
  const anchors = createTurnContextAnchors();
  let completedTurns = config.completedTurns ?? 0;
  let waiting: "waiting_user" | "waiting_external" | undefined;
  let actionFailed = false;
  let policyViolation: GeneralAgentError | undefined;
  // Agent tasks run until the model finishes, waits for input, or the user cancels.
  // Only bounded internal operations (for example compaction) supply a turn budget.
  const maxTurns = turn.domain?.maxTurns ?? config.maxTurns;
  if (maxTurns !== undefined && (!Number.isSafeInteger(maxTurns) || maxTurns < 1)) throw new Error("Invalid general agent turn budget");
  if (!Number.isSafeInteger(completedTurns) || completedTurns < 0) throw new Error("Invalid completed general agent turns");
  if (maxTurns !== undefined && completedTurns >= maxTurns) throw new GeneralAgentError("TURN_BUDGET_EXHAUSTED", "内部操作的显式执行预算已用完");
  if (config.maxOutputTokens !== undefined && (!Number.isSafeInteger(config.maxOutputTokens) || config.maxOutputTokens < 1
    || config.maxOutputTokens > config.model.maxTokens)) throw new Error("Invalid general agent output budget");
  const visible = () => turn.capabilities.filter(capability => capability.available);
  const scheduler = createToolScheduler(2);
  const useGeneralToolScheduling = config.interactionEnabled && !turn.domain;
  const loopGuard = useGeneralToolScheduling ? new ToolCallLoopGuard({ threshold: 5, exemptTools: [] }) : undefined;
  let correction = "";
  let pendingDelivery = "";
  const systemPrompt = () => [turn.systemPrompt + correction, pendingDelivery].filter(Boolean).join("\n\n");
  const tools = () => visible().map(capability => !useGeneralToolScheduling ? capability.tool : ({
    ...capability.tool,
    // Pi schedules a batch in transcript order when it contains a write.
    // The inner FIFO cannot order calls that arrive after asynchronous preflight.
    executionMode: capability.effect === "read" ? capability.tool.executionMode : "sequential",
    execute: (...args: Parameters<typeof capability.tool.execute>) => scheduler.run(
      capability.effect === "read" ? capability.concurrency : "exclusive", async signal => {
        // SDK parallel preparation runs before execution. Recheck inside the gate,
        // and establish a waiting barrier before releasing it to subsequent calls.
        if (waiting || actionFailed) throw new GeneralAgentError("TOOL_SKIPPED", "前序工具等待处理，不启动后续工具");
        const result = await capability.tool.execute(args[0], args[1], signal, args[3]);
        const status = generalToolOutcome(result);
        if (status === "waiting_user" || status === "waiting_external") waiting = status;
        if (status === "failed" && (result.details as { requiresUserAction?: boolean } | undefined)?.requiresUserAction) actionFailed = true;
        return result;
      }, args[2]),
  }));
  // 通用 agent 的上下文投影是独立策略链（turn→context→project 三段，支持每回合刷新），
  // 与委托/审阅执行器的 createExecutorContextTransform 压缩装配是两回事，勿合并。
  const options: AgentOptions = {
    initialState: { model: config.model, systemPrompt: systemPrompt(), tools: tools(), messages: config.history },
    streamFn: config.maxOutputTokens !== undefined
      ? (model, context, options) => (turn.domain?.streamFn ?? config.streamFn)(model, context, { ...options, maxTokens: config.maxOutputTokens })
      : (model, context, options) => (turn.domain?.streamFn ?? config.streamFn)(model, context, options),
    getApiKey: provider => turn.domain?.getApiKey ? turn.domain.getApiKey(provider) : config.apiKey,
    convertToLlm: messages => turn.domain?.convertToLlm
      ? turn.domain.convertToLlm(messages)
      : messages.filter((message): message is import("@earendil-works/pi-ai").Message => ["system", "user", "assistant", "toolResult"].includes(message.role)),
    sessionId: config.sessionId,
    toolExecution: turn.domain?.toolExecution ?? (config.interactionEnabled ? "parallel" : "sequential"),
    transformContext: async (messages, signal) => {
      const source = config.refreshHistory ? await config.refreshHistory(messages, signal) : messages;
      const domain = turn.domain?.transformContext ? await turn.domain.transformContext(source, signal) : source;
      const projected = turn.transformContext ? await turn.transformContext(domain, signal) : domain;
      const transformed = config.transformContext ? await config.transformContext(projected, signal) : projected;
      const nonSystemTransformed = transformed.filter(message => message.role !== "system");
      const nonSystemSource = source.filter(message => message.role !== "system");
      anchors.setTurnContext(turn.turnContext);
      const plan = anchors.plan(nonSystemTransformed);
      const result = config.projectContext ? await config.projectContext(nonSystemTransformed, {
        systemPrompt: systemPrompt(), tools: tools(), contextWindowTokens: config.model.contextWindow,
        reservedOutputTokens: config.maxOutputTokens ?? config.model.maxTokens,
        fixedInputTokens: estimateInjectedTokens(plan.injectedMessages),
      }, signal, nonSystemSource) : nonSystemTransformed;
      return preserveSystemMessages(transformed, plan.apply(result));
    },
    beforeToolCall: async (context, signal) => {
      signal?.throwIfAborted();
      if (waiting || actionFailed) return { block: true, terminate: true, reason: "TOOL_SKIPPED: 前序工具等待处理，不启动后续工具" };
      const capability = visible().find(c => c.tool.name === context.toolCall.name);
      if (!capability) return { block: true, reason: "CAPABILITY_UNAVAILABLE: 当前能力不可用" };
      const policy = decideToolPolicy({ actorId: config.actorId, toolName: capability.tool.name, effect: capability.effect,
        resources: await capability.resources?.(context.args) ?? [], authorizedEffects: await config.authorizedEffects() });
      if (!policy.allowed) {
        policyViolation = new GeneralAgentError(policy.code, policy.code, 403);
        return { block: true, terminate: true, reason: policy.code };
      }
      try { await capability.preflight?.(context.args); }
      catch (error) {
        if (error instanceof GeneralAgentError && (error.code === "FORBIDDEN_RESOURCE" || error.code === "NEEDS_AUTHORIZATION" || error.httpStatus === 403)) {
          policyViolation = error;
          return { block: true, terminate: true, reason: error.code };
        }
        return { block: true, reason: error instanceof GeneralAgentError ? `${error.code}: ${error.message}` : "当前权限或资源无法验证，请稍后重试" };
      }
      return config.beforeToolCall?.(context, signal);
    },
    afterToolCall: async (context, signal) => {
      const result = await config.afterToolCall?.(context, signal);
      const status = generalToolOutcome({ details: result?.details ?? context.result.details });
      if (!context.isError && (status === "waiting_user" || status === "waiting_external")) {
        waiting = status;
        return { ...result, terminate: true };
      }
      const details = (result?.details ?? context.result.details) as { requiresUserAction?: boolean } | undefined;
      if (status === "failed" && details?.requiresUserAction) {
        actionFailed = true;
        return { ...result, isError: true, terminate: true };
      }
      const budget = maxTurns !== undefined && completedTurns + 1 >= maxTurns ? { terminate: true } : {};
      return status === "failed" || status === "cancelled" ? { ...result, ...budget, isError: true } : { ...result, ...budget };
    },
    finishTurn: async ({ message }) => {
      if (message.stopReason === "error" || message.stopReason === "aborted") return;
      completedTurns++;
      if (waiting || actionFailed || maxTurns !== undefined && completedTurns >= maxTurns) return { action: "end" };
      if (message.stopReason === "length") return { action: "continue" };
      if (message.stopReason === "stop" && turn.pendingDelivery) {
        pendingDelivery = await turn.pendingDelivery() ?? "";
        if (pendingDelivery) return { action: "continue" };
      }
    },
    prepareNextTurnWithContext: async context => {
      turn = await config.prepareTurn();
      return { context: { ...context.context, tools: tools() }, messages: runtimeSystemUpdate(context.context.messages, systemPrompt()) };
    },
  };
  return {
    options,
    input: config.input, signal: config.signal, onReady: config.onReady,
    onEvent: async (event, signal) => {
      await turn.domain?.onEvent?.(event, signal);
      if (event.type === "turn_end" && loopGuard) {
        const repeated = event.message.role === "assistant" ? loopGuard.recordTurn({ message: event.message, toolResults: event.toolResults }) : null;
        correction = repeated ? "\n\n检测到连续重复调用相同工具和参数。请检查是否得到新进展；若没有，请调整查找策略或交付已有证据并说明缺口。正常分页或结果持续变化可继续，不能编造完成。" : "";
      }
      await config.onEvent?.(event, signal);
    },
    complete: agent => {
    if (policyViolation) throw policyViolation;
    if (turn.domain?.complete) {
      const result = { ...turn.domain.complete(generalExecutionMessages(agent.state.messages), completedTurns), messages: agent.state.messages };
      const failure = generalUserActionFailure(agent.state.messages);
      return failure ? { ...result, errorMessage: failure.message ?? "工具执行失败，进度已保留" } : result;
    }
    const last = generalExecutionMessages(agent.state.messages).reverse().find(message => message.role === "assistant") as AssistantMessage | undefined;
    const responseText = continuedAssistantText(generalExecutionMessages(agent.state.messages));
    const failure = generalUserActionFailure(agent.state.messages);
    const errorMessage = (failure ? failure.message ?? "工具执行失败，进度已保留" : undefined) ?? last?.errorMessage ?? (!waiting && last?.stopReason === "length"
      ? "模型输出达到长度上限，已有内容已保留，尚未完成最终交付"
      : !waiting && maxTurns !== undefined && completedTurns >= maxTurns && last?.stopReason === "toolUse"
      ? "任务达到本轮执行上限，已有进度与工具结果已保留，尚未完成最终交付"
      : !waiting && !responseText.trim() && !generalHasArtifactDelivery(agent.state.messages)
        ? "模型未生成可交付的答复或产物，已有过程保留，请继续此任务" : undefined);
    return { responseText, messages: agent.state.messages, ...(errorMessage ? { errorMessage } : {}) };
    },
  };
}
