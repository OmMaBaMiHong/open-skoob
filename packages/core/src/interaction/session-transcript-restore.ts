import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { readTranscriptEvents } from "./session-transcript.js";
import {
  BookSessionSchema,
  type BookSession,
  type InteractionMessage,
  type ToolExecution,
  type CreationStrategy,
  type PlayMode,
} from "./session.js";
import type { ContextCompactedEvent, MessageEvent, SessionKind, TranscriptEvent } from "./session-transcript-schema.js";

function isObject<T>(value: T): value is T & Record<string, unknown> {
  return !!value && typeof value === "object";
}

function contentBlocks(message: Record<string, unknown>): unknown[] {
  return Array.isArray(message.content) ? message.content : [];
}

function hasTextContent(message: Record<string, unknown>): boolean {
  return contentBlocks(message).some(
    (block) =>
      isObject(block) &&
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.length > 0,
  );
}

function hasToolCallContent(message: Record<string, unknown>): boolean {
  return contentBlocks(message).some(
    (block) => isObject(block) && block.type === "toolCall" && typeof block.id === "string",
  );
}

function toolCallIds(message: Record<string, unknown>): string[] {
  return contentBlocks(message)
    .filter(
      (block): block is Record<string, unknown> =>
        isObject(block) && block.type === "toolCall" && typeof block.id === "string",
    )
    .map((block) => block.id as string);
}

function isThinkingBlock(block: unknown): boolean {
  return isObject(block) && (block.type === "thinking" || block.type === "redacted_thinking");
}

function removeTrailingThinking(message: AgentMessage): AgentMessage {
  if (!isObject(message) || message.role !== "assistant" || !Array.isArray(message.content)) {
    return message;
  }

  const content = [...message.content];
  while (content.length > 0 && isThinkingBlock(content[content.length - 1])) {
    content.pop();
  }

  if (content.length === message.content.length) return message;
  return { ...message, content } as AgentMessage;
}

const emptyUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export const TOOL_RESULT_BRIDGE_TEXT = "I have processed the tool results.";
const MAX_RESTORED_DIALOGUE_MESSAGES = 12;
const MAX_RESTORED_TOOL_SUMMARY_ITEMS = 12;
const RESTORED_TOOL_SUMMARY_CHARS = 300;
/**
 * 恢复保真窗口（审计 P0-1：此前的"12 条对话 + 8 行 180 字符工具摘要"是有损近似，
 * Agent 醒来后必须靠工具重读重做同一段工作——这是崩溃重试烧掉六成 token 的直接机理）。
 * 最近一段历史按**原样**恢复（含 toolCall/toolResult 配对），只对单条工具结果限长；
 * 更早的历史仍走摘要 + 文本对话。窗口用条数与字符双预算封顶。
 */
const RESTORED_VERBATIM_MESSAGE_WINDOW = 24;
const RESTORED_VERBATIM_CHAR_BUDGET = 60_000;
const RESTORED_TOOL_RESULT_CHAR_CAP = 4_000;
/** 压平成文本的历史工具调用：保留参数摘要（写了什么、查了什么），单值与总量都封顶。 */
const RESTORED_TOOL_ARG_VALUE_CHARS = 160;
const RESTORED_TOOL_ARGS_CHARS = 600;
const RESTORED_HISTORY_BOUNDARY_ZH =
  "[已完成的历史上下文]\n" +
  "以上是已经完成并提交的历史上下文，只能用于回忆，不代表当前轮已经执行了动作。\n" +
  "当前轮必须优先遵循用户接下来输入的最新指令；如果最新输入是提问、讨论或确认，直接回答，不要因为历史工具结果跳过判断或继续执行旧动作。";
const RESTORED_HISTORY_BOUNDARY_EN =
  "[Completed history context]\n" +
  "The messages above are completed and committed history. Use them only as memory; they do not mean any action has already run in the current turn.\n" +
  "For the current turn, prioritize the next user instruction. If it is a question, discussion, or confirmation, answer directly instead of continuing an old tool action.";

function toolResultBridgeMessage(timestamp: number): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: TOOL_RESULT_BRIDGE_TEXT }],
    api: "openai-completions",
    provider: "skoob",
    model: "synthetic-tool-result-bridge",
    usage: emptyUsage,
    stopReason: "stop",
    timestamp,
  } as AgentMessage;
}

function addToolResultBridges(messages: AgentMessage[]): AgentMessage[] {
  const bridged: AgentMessage[] = [];

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    bridged.push(message);

    if (!isObject(message) || message.role !== "toolResult") continue;

    const next = messages[i + 1];
    if (isObject(next) && (next.role === "toolResult" || next.role === "assistant")) continue;

    const timestamp = typeof message.timestamp === "number" ? message.timestamp + 1 : Date.now();
    bridged.push(toolResultBridgeMessage(timestamp));
  }

  return bridged;
}

function systemMessage(content: string, timestamp: number): AgentMessage {
  return {
    role: "system",
    content,
    timestamp,
  } as unknown as AgentMessage;
}

export function appendRestoredHistoryBoundary(
  messages: AgentMessage[],
  language: string,
): AgentMessage[] {
  if (messages.length === 0) return messages;
  const timestamp = messages.reduce((max, message) => {
    if (isObject(message) && typeof message.timestamp === "number") {
      return Math.max(max, message.timestamp);
    }
    return max;
  }, 0) || Date.now();
  return [
    ...messages,
    systemMessage(
      language === "zh" ? RESTORED_HISTORY_BOUNDARY_ZH : RESTORED_HISTORY_BOUNDARY_EN,
      timestamp + 1,
    ),
  ];
}

export function cleanRestoredAgentMessages(messages: AgentMessage[]): AgentMessage[] {
  const availableToolCalls = new Set<string>();
  for (const message of messages) {
    if (isObject(message) && message.role === "assistant") {
      for (const id of toolCallIds(message)) availableToolCalls.add(id);
    }
  }

  const cleaned = messages.filter((message) => {
    if (!isObject(message)) return false;
    const restoredMessage = message as unknown as Record<string, unknown>;
    const role = restoredMessage.role;
    if (role === "toolResult") {
      return typeof restoredMessage.toolCallId === "string" && availableToolCalls.has(restoredMessage.toolCallId);
    }
    if (role === "assistant") {
      return hasTextContent(message) || hasToolCallContent(message);
    }
    return role === "user" || role === "system";
  });

  if (cleaned.length === 0) return cleaned;
  const last = cleaned[cleaned.length - 1];
  if (isObject(last) && last.role === "assistant") {
    cleaned[cleaned.length - 1] = removeTrailingThinking(last);
  }

  return cleaned;
}

interface TargetModelIdentity {
  readonly api?: unknown;
  readonly provider?: unknown;
  readonly id?: unknown;
  readonly compat?: unknown;
}

function requiresAssistantAfterToolResult(target: TargetModelIdentity): boolean {
  return !!(
    target.compat &&
    typeof target.compat === "object" &&
    (target.compat as { requiresAssistantAfterToolResult?: unknown }).requiresAssistantAfterToolResult === true
  );
}

function isSameAssistantModel(message: Record<string, unknown>, target: TargetModelIdentity): boolean {
  return (
    typeof message.api === "string" &&
    typeof message.provider === "string" &&
    typeof message.model === "string" &&
    message.api === target.api &&
    message.provider === target.provider &&
    message.model === target.id
  );
}

export function adaptRestoredAgentMessagesForModel(
  messages: AgentMessage[],
  target: TargetModelIdentity,
): AgentMessage[] {
  const adapted: AgentMessage[] = [];

  const pushToolResultsAsSystem = (
    toolResults: AgentMessage[],
    calls: ReadonlyMap<string, Record<string, unknown>> = new Map(),
  ) => {
    const lines = toolResults.flatMap((message) => {
      const raw: Record<string, unknown> = isObject(message) ? message : {};
      const toolName = typeof raw.toolName === "string" ? raw.toolName : "tool";
      const toolCallId = typeof raw.toolCallId === "string" ? raw.toolCallId : "unknown";
      const args = summarizeToolArguments(calls.get(toolCallId)?.arguments);
      const text = contentBlocks(raw)
        .map((block) => {
          if (isObject(block) && block.type === "text" && typeof block.text === "string") {
            return block.text;
          }
          return "";
        })
        .filter(Boolean)
        .join("\n")
        .trim() || "(empty tool result)";
      return [`- ${toolName} (${toolCallId})${args ? ` args=${args}` : ""}:`, text];
    });
    const timestamp = toolResults.reduce((max, message) => {
      if (isObject(message) && typeof message.timestamp === "number") {
        return Math.max(max, message.timestamp);
      }
      return max;
    }, 0) || Date.now();
    adapted.push(systemMessage([
      "[Historical tool results]",
      "These are completed historical tool results. They are state context, not a new user request.",
      ...lines,
    ].join("\n"), timestamp));
  };

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!isObject(message)) continue;

    if (message.role === "assistant") {
      const content = contentBlocks(message);
      const isBridge = content.length === 1 &&
        isObject(content[0]) &&
        content[0].type === "text" &&
        typeof content[0].text === "string" &&
        content[0].text.trim() === TOOL_RESULT_BRIDGE_TEXT;
      const previous = adapted[adapted.length - 1];
      const previousRole = isObject(previous)
        ? (previous as Record<string, unknown>).role
        : undefined;
      if (
        isBridge &&
        isObject(previous) &&
        (previousRole === "user" || previousRole === "system") &&
        typeof previous.content === "string" &&
        (previous.content.startsWith("[Tool results]") || previous.content.startsWith("[Historical tool results]"))
      ) {
        continue;
      }

      const contentWithoutThinking = content.filter((block) => !isThinkingBlock(block));
      const toolCallBlocks = new Map(
        contentWithoutThinking
          .filter(
            (block): block is Record<string, unknown> =>
              isObject(block) && block.type === "toolCall" && typeof block.id === "string",
          )
          .map((block) => [block.id as string, block] as const),
      );
      const foreignToolCallIds = new Set(toolCallBlocks.keys());

      if (foreignToolCallIds.size === 0) {
        if (Array.isArray(message.content) && isSameAssistantModel(message, target)) {
          adapted.push(message);
          continue;
        }
        const rewritten = contentWithoutThinking.length === content.length
          ? message
          : ({ ...message, content: contentWithoutThinking } as AgentMessage);
        if (
          contentWithoutThinking.some(
            (block) =>
              isObject(block) &&
              block.type === "text" &&
              typeof block.text === "string" &&
              block.text.length > 0,
          )
        ) {
          adapted.push(rewritten);
        }
        continue;
      }

      const textContent = contentWithoutThinking.filter(
        (block): block is { type: "text"; text: string } =>
          isObject(block) &&
          block.type === "text" &&
          typeof block.text === "string" &&
          block.text.trim().length > 0,
      );
      if (textContent.length > 0) {
        adapted.push({ ...message, content: textContent } as AgentMessage);
      }

      const toolResults: AgentMessage[] = [];
      let nextIndex = index + 1;
      while (nextIndex < messages.length) {
        const next = messages[nextIndex];
        if (
          !isObject(next) ||
          next.role !== "toolResult" ||
          typeof next.toolCallId !== "string" ||
          !foreignToolCallIds.has(next.toolCallId)
        ) {
          break;
        }
        toolResults.push(next);
        nextIndex += 1;
      }
      if (toolResults.length > 0) {
        pushToolResultsAsSystem(toolResults, toolCallBlocks);
        index = nextIndex - 1;
      } else {
        // 没有配对结果的调用（中断/未完成）：只留调用摘要，不恢复成原生 toolCall（避免配对破损）。
        const timestamp = typeof message.timestamp === "number" ? message.timestamp : Date.now();
        adapted.push(systemMessage([
          "[Historical tool calls without results]",
          ...[...toolCallBlocks.values()].map((block) => {
            const args = summarizeToolArguments(block.arguments);
            return `- ${typeof block.name === "string" ? block.name : "tool"} (${String(block.id)})${args ? ` args=${args}` : ""}`;
          }),
        ].join("\n"), timestamp));
      }
      continue;
    }

    if (message.role === "toolResult") {
      pushToolResultsAsSystem([message]);
      continue;
    }

    adapted.push(message);
  }

  const filtered = adapted.filter((message) => {
    if (!isObject(message) || message.role !== "assistant") return true;
    return hasTextContent(message) || hasToolCallContent(message);
  });

  return requiresAssistantAfterToolResult(target)
    ? addToolResultBridges(filtered)
    : filtered;
}

/** 工具参数的紧凑摘要：长字符串截断，整体封顶；解析不了就不给。 */
function summarizeToolArguments(args: unknown): string {
  if (args === undefined || args === null) return "";
  let text: string;
  try {
    text = JSON.stringify(args, (_key, value) => typeof value === "string" && value.length > RESTORED_TOOL_ARG_VALUE_CHARS
      ? `${value.slice(0, RESTORED_TOOL_ARG_VALUE_CHARS)}…(${value.length} chars)`
      : value) ?? "";
  } catch {
    return "";
  }
  if (!text || text === "{}") return "";
  return text.length > RESTORED_TOOL_ARGS_CHARS ? `${text.slice(0, RESTORED_TOOL_ARGS_CHARS)}…` : text;
}

export function committedMessageEvents(events: TranscriptEvent[], sessionKind?: SessionKind): MessageEvent[] {
  const requestKinds = new Map(
    events
      .filter((event) => event.type === "request_started")
      .map((event) => [event.requestId, event.sessionKind]),
  );
  const committed = new Set(
    events
      .filter((event) => event.type === "request_committed")
      .filter((event) => {
        if (!sessionKind) return true;
        const kind = requestKinds.get(event.requestId);
        return kind === undefined || kind === sessionKind;
      })
      .map((event) => event.requestId),
  );

  return events
    .filter((event): event is MessageEvent => event.type === "message" && committed.has(event.requestId))
    .sort((a, b) => a.seq - b.seq);
}

function requestKindMap(events: TranscriptEvent[]): Map<string, SessionKind | undefined> {
  return new Map(
    events
      .filter((event) => event.type === "request_started")
      .map((event) => [event.requestId, event.sessionKind]),
  );
}

function textOnlyAgentMessage(event: MessageEvent): AgentMessage | null {
  const raw = event.message as Record<string, unknown>;
  if (!isObject(raw) || event.role === "toolResult") return null;

  if (event.role === "user" || event.role === "system") {
    const content = textFromContent(raw.content);
    return content ? { role: event.role, content, timestamp: event.timestamp } as AgentMessage : null;
  }

  if (event.role === "assistant") {
    const textBlocks = contentBlocks(raw).filter(
      (block): block is { type: "text"; text: string } =>
        isObject(block) &&
        block.type === "text" &&
        typeof block.text === "string" &&
        block.text.trim().length > 0,
    );
    if (textBlocks.length === 0) return null;
    return {
      ...raw,
      role: "assistant",
      content: textBlocks,
      timestamp: event.timestamp,
    } as AgentMessage;
  }

  return null;
}

function buildHistoricalToolSummaryFromCommitted(
  committed: ReadonlyArray<MessageEvent>,
  kinds: ReadonlyMap<string, SessionKind | undefined>,
  sessionKind?: SessionKind,
): AgentMessage | null {
  const calls = new Map<string, { tool: string; agent?: string; timestamp: number }>();
  const summaries: Array<{ timestamp: number; line: string }> = [];

  for (const event of committed) {
    const requestKind = kinds.get(event.requestId);
    if (sessionKind && requestKind !== sessionKind) {
      continue;
    }

    const raw = event.message as Record<string, unknown>;
    if (!isObject(raw)) continue;

    if (event.role === "assistant") {
      for (const block of contentBlocks(raw)) {
        if (!isObject(block) || block.type !== "toolCall") continue;
        const id = typeof block.id === "string" ? block.id : "";
        if (!id) continue;
        const tool = typeof block.name === "string" && block.name ? block.name : "tool";
        const args = isObject(block.arguments) ? block.arguments : undefined;
        const agent = typeof args?.agent === "string" ? args.agent : undefined;
        calls.set(`${event.requestId}\0${id}`, {
          tool,
          ...(agent ? { agent } : {}),
          timestamp: event.timestamp,
        });
      }
      continue;
    }

    if (event.role !== "toolResult") continue;
    const toolCallId = typeof raw.toolCallId === "string"
      ? raw.toolCallId
      : event.toolCallId ?? "";
    const call = calls.get(`${event.requestId}\0${toolCallId}`);
    const tool = typeof raw.toolName === "string" && raw.toolName
      ? raw.toolName
      : call?.tool ?? "tool";
    const agent = call?.agent;
    const status = raw.isError === true ? "failed" : "completed";
    const text = textFromContent(raw.content).replace(/\s+/g, " ").trim();
    const trimmed = text.length > RESTORED_TOOL_SUMMARY_CHARS
      ? `${text.slice(0, RESTORED_TOOL_SUMMARY_CHARS)}...`
      : text;
    summaries.push({
      timestamp: event.timestamp,
      line: `- ${tool}${agent ? `:${agent}` : ""} ${status}${trimmed ? ` — ${trimmed}` : ""}`,
    });
  }

  if (summaries.length === 0) return null;
  const latest = summaries.slice(-MAX_RESTORED_TOOL_SUMMARY_ITEMS);
  const timestamp = latest.reduce((max, item) => Math.max(max, item.timestamp), 0) || Date.now();
  return systemMessage([
    "[历史状态摘要]",
    "以下是已经完成的历史工具动作摘要，只说明当前状态；不是当前用户的新指令，也不表示本轮已经执行。",
    ...latest.map((item) => item.line),
  ].join("\n"), timestamp);
}

/** 兼容入口：从完整事件流构建工具动作摘要。 */
export function buildHistoricalToolSummary(events: TranscriptEvent[], sessionKind?: SessionKind): AgentMessage | null {
  return buildHistoricalToolSummaryFromCommitted(committedMessageEvents(events, sessionKind), requestKindMap(events), sessionKind);
}

function requestIdsWithToolActivity(events: ReadonlyArray<MessageEvent>): Set<string> {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.role === "toolResult") {
      ids.add(event.requestId);
      continue;
    }
    const raw = event.message as Record<string, unknown>;
    if (!isObject(raw)) continue;
    if (contentBlocks(raw).some((block) => isObject(block) && block.type === "toolCall")) {
      ids.add(event.requestId);
    }
  }
  return ids;
}

/** 按恢复后的实际大小计（工具结果先按单条上限截断）：一条超大结果不能提前吃光窗口预算。 */
function eventCharSize(event: MessageEvent): number {
  const raw = event.message as Record<string, unknown>;
  if (!isObject(raw)) return 0;
  if (event.role === "toolResult") return JSON.stringify({ ...raw, content: capToolResultContent(raw.content) }).length;
  return JSON.stringify(raw).length;
}

/**
 * 选最近一段「原样恢复窗口」：条数与字符双预算封顶，从尾部向前收。
 * 窗口起点不能落在 toolResult 上（它的 toolCall 在更早的事件里），向前扩到该轮起点。
 */
export function selectVerbatimWindow(events: ReadonlyArray<MessageEvent>): {
  older: MessageEvent[];
  window: MessageEvent[];
} {
  if (events.length === 0) return { older: [], window: [] };
  let start = events.length;
  let chars = 0;
  while (start > 0) {
    if (events.length - start >= RESTORED_VERBATIM_MESSAGE_WINDOW) break;
    const size = eventCharSize(events[start - 1]!);
    if (chars + size > RESTORED_VERBATIM_CHAR_BUDGET) break;
    start -= 1;
    chars += size;
  }
  while (start > 0 && events[start]?.role === "toolResult") start -= 1;
  return { older: events.slice(0, start), window: events.slice(start) };
}

/** 工具结果的文本块限长；超限打截断标记（完整原文在盘上，模型可按需重读）。 */
function capToolResultContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  let used = 0;
  let noted = false;
  let cappedAny = false;
  const blocks = content.map((block) => {
    if (!isObject(block) || block.type !== "text" || typeof block.text !== "string") return block;
    if (used + block.text.length <= RESTORED_TOOL_RESULT_CHAR_CAP) {
      used += block.text.length;
      return block;
    }
    cappedAny = true;
    const keep = Math.max(0, RESTORED_TOOL_RESULT_CHAR_CAP - used);
    used = RESTORED_TOOL_RESULT_CHAR_CAP;
    const head = keep > 0 ? block.text.slice(0, keep) : "";
    const suffix = noted ? "" : "\n[已截断：仅保留最近窗口内该工具结果的前一部分；完整原文在盘上，需要时用 read/grep 取回。]";
    noted = true;
    return { ...block, text: `${head}${suffix}` };
  });
  return cappedAny ? blocks : content;
}

/** 恢复保真：按事件重建完整 AgentMessage（保留 toolCall 块与 toolResult，剔除 thinking）。 */
export function verbatimAgentMessage(event: MessageEvent): AgentMessage | null {
  const raw = event.message as Record<string, unknown>;
  if (!isObject(raw)) return null;

  if (event.role === "toolResult") {
    return {
      ...raw,
      role: "toolResult",
      timestamp: event.timestamp,
      content: capToolResultContent(raw.content),
    } as AgentMessage;
  }
  if (event.role === "user" || event.role === "system") return textOnlyAgentMessage(event);
  if (event.role === "assistant") {
    const blocks = contentBlocks(raw).filter((block) => !isThinkingBlock(block));
    if (blocks.length === 0) return null;
    return { ...raw, role: "assistant", content: blocks, timestamp: event.timestamp } as AgentMessage;
  }
  return null;
}

export async function restoreAgentMessagesFromTranscript(
  projectRoot: string,
  sessionId: string,
  sessionKind?: SessionKind,
): Promise<AgentMessage[]> {
  return restoreAgentMessagesFromTranscriptEvents(await readTranscriptEvents(projectRoot, sessionId), sessionKind);
}

/** Restore one immutable transcript snapshot; adoption must not race a second history read. */
export function restoreAgentMessagesFromTranscriptEvents(events: TranscriptEvent[], sessionKind?: SessionKind): AgentMessage[] {
  const kinds = requestKindMap(events);
  const compaction = latestCommittedCompaction(events, kinds, sessionKind);
  // 已落库的压缩摘要覆盖的前缀不再逐条恢复：摘要替代它，驱逐重建后不必重新摘要。
  const committed = committedMessageEvents(events, sessionKind)
    .filter((event) => !compaction || event.seq > compaction.coveredThroughSeq);
  const { older, window } = selectVerbatimWindow(committed);

  const summary = buildHistoricalToolSummaryFromCommitted(older, kinds, sessionKind);
  const toolRequestIds = requestIdsWithToolActivity(older);
  const dialogue = older
    .filter((event) => {
      if (!toolRequestIds.has(event.requestId)) return true;
      // Legacy events have no sessionKind. Keep the user's own words as
      // conversation memory, but do not replay the old tool call/result.
      return Boolean(sessionKind && kinds.get(event.requestId) === undefined && event.role === "user");
    })
    .map((event) => textOnlyAgentMessage(event))
    .filter((message): message is AgentMessage => message !== null)
    .slice(-MAX_RESTORED_DIALOGUE_MESSAGES);
  // Legacy safety rule (unknown request mode): tool call/results of unknown-mode
  // requests must not replay raw when restoring into a known session kind — the
  // verbatim fidelity window must not reopen that hole. Plain dialogue stays.
  const eventHasToolActivity = (event: MessageEvent): boolean =>
    event.role === "toolResult" || hasToolCallContent(event.message as Record<string, unknown>);
  const verbatimWindow = window
    .filter((event) => !(sessionKind && kinds.get(event.requestId) === undefined && eventHasToolActivity(event)))
    .map((event) => verbatimAgentMessage(event))
    .filter((message): message is AgentMessage => message !== null);

  return [
    ...(compaction ? [systemMessage([
      "[Historical evidence summary]",
      "Summary of earlier committed conversation and tool work; not a new user request. Apply only constraints that still govern the current task.",
      compaction.summary,
    ].join("\n"), compaction.timestamp)] : []),
    ...(summary ? [summary] : []),
    ...dialogue,
    ...verbatimWindow,
  ];
}

/** Structured native messages are already the host transcript, including the user
 * input of a cancelled or failed turn. Other historical formats keep their
 * existing import rules and restoration boundary. */
export function restoreBookRuntimeHistory(events: TranscriptEvent[], sessionKind: SessionKind,
  model: TargetModelIdentity, language: string, coveredThroughSeq?: number): AgentMessage[] {
  const kinds = requestKindMap(events);
  const metadata = events.filter(event => event.type !== "message");
  const restored: AgentMessage[] = [];
  let legacy: MessageEvent[] = [];
  const flush = () => {
    if (!legacy.length) return;
    const imported = restoreAgentMessagesFromTranscriptEvents([...metadata, ...legacy], sessionKind);
    restored.push(...appendRestoredHistoryBoundary(adaptRestoredAgentMessagesForModel(imported, model), language));
    legacy = [];
  };
  for (const event of events) {
    if (event.type !== "message" || event.seq <= (coveredThroughSeq ?? -1)) continue;
    const kind = kinds.get(event.requestId);
    if ((!event.piNative && event.piTurnIndex === undefined) || kind === undefined) {
      legacy.push(event);
    } else if (kind === sessionKind) {
      flush();
      const message = event.message as AgentMessage;
      if (message.role === "user") {
        // JSONB orders object keys; reconstruct the original Pi input block
        // order and remove UI sender metadata before restoring the prompt.
        const { senderId: _id, senderName: _name, ...input } = message as typeof message & { senderId?: string; senderName?: string };
        const content = Array.isArray(input.content) ? input.content.map(part => {
          const { type, ...body } = part;
          return { type, ...body } as typeof part;
        }) : input.content;
        restored.push({ ...input, content });
      } else restored.push(message);
    }
  }
  flush();
  return restored;
}

function latestCommittedCompaction(
  events: ReadonlyArray<TranscriptEvent>,
  kinds: ReadonlyMap<string, SessionKind | undefined>,
  sessionKind?: SessionKind,
): ContextCompactedEvent | undefined {
  const committed = new Set(events.filter((event) => event.type === "request_committed").map((event) => event.requestId));
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.type !== "context_compacted" || !committed.has(event.requestId)) continue;
    const kind = kinds.get(event.requestId);
    if (sessionKind && kind !== undefined && kind !== sessionKind) continue;
    return event;
  }
  return undefined;
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type: string; text: string } =>
        isObject(block) && block.type === "text" && typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("");
}

function thinkingFromContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const value = content
    .filter((block): block is Record<string, unknown> => isObject(block) && block.type === "thinking")
    .map((block) => typeof block.thinking === "string" ? block.thinking : "")
    .join("");
  return value || undefined;
}

function joinThinking(parts: ReadonlyArray<string | undefined>): string | undefined {
  const values = parts
    .map((part) => part?.trim() ?? "")
    .filter((part) => part.length > 0);
  return values.length > 0 ? values.join("\n\n---\n\n") : undefined;
}

function firstUserMessageTitle(messages: InteractionMessage[]): string | null {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const oneLine = message.content.trim().replace(/\s+/g, " ");
    if (!oneLine) return null;
    return oneLine.length > 20 ? `${oneLine.slice(0, 20)}…` : oneLine;
  }
  return null;
}

export function messageEventToInteractionMessage(
  event: MessageEvent,
  restoredToolExecutions?: ToolExecution[],
  restoredThinking?: ReadonlyArray<string>,
  options: { suppressAssistantText?: boolean } = {},
): InteractionMessage | null {
  const raw = event.message as Record<string, unknown>;
  if (!isObject(raw)) return null;
  if (event.role === "toolResult") return null;
  const identity = { id: event.uuid,
    ...(typeof raw.senderId === "string" ? { senderId: raw.senderId } : {}),
    ...(typeof raw.senderName === "string" ? { senderName: raw.senderName } : {}) };

  if (event.role === "user") {
    const content = textFromContent(raw.content);
    return content ? { ...identity, role: "user", content, timestamp: event.timestamp } : null;
  }

  if (event.role === "assistant") {
    const rawText = textFromContent(raw.content);
    const content = options.suppressAssistantText ? "" : rawText;
    const thinking = joinThinking([
      ...(restoredThinking ?? []),
      thinkingFromContent(raw.content),
      event.legacyDisplay?.thinking,
      options.suppressAssistantText ? rawText : undefined,
    ]);
    const toolExecutions = restoredToolExecutions?.length
      ? restoredToolExecutions
      : event.legacyDisplay?.toolExecutions as ToolExecution[] | undefined;
    if (!content && !thinking && !toolExecutions?.length) return null;
    if (!content && !toolExecutions?.length) return null;
    return {
      ...identity,
      role: "assistant",
      content,
      ...(thinking ? { thinking } : {}),
      ...(toolExecutions?.length ? { toolExecutions } : {}),
      timestamp: event.timestamp,
    };
  }

  if (event.role === "system") {
    const content = textFromContent(raw.content);
    return content ? { ...identity, role: "system", content, timestamp: event.timestamp } : null;
  }

  return null;
}

function messageEventsToInteractionMessages(events: MessageEvent[]): InteractionMessage[] {
  type RestoredToolCall = {
    id: string;
    tool: string;
    args?: Record<string, unknown>;
    timestamp: number;
  };

  const agentLabels: Record<string, string> = {
    architect: "建书",
    writer: "写作",
    auditor: "审计",
    reviser: "修订",
    exporter: "导出",
  };
  const toolLabels: Record<string, string> = {
    read: "读取文件",
    edit: "编辑文件",
    grep: "搜索",
    ls: "列目录",
    propose_action: "确认动作",
    short_fiction_run: "短篇生产",
    generate_cover: "生成封面",
    play_edit: "编辑互动世界",
    play_start: "启动互动世界",
    play_revise: "重做互动回合",
    play_step: "推进互动世界",
  };

  const messages: InteractionMessage[] = [];
  const toolCalls = new Map<string, RestoredToolCall>();
  let pendingToolExecutions: ToolExecution[] = [];
  let pendingThinking: string[] = [];
  let activeRequestId: string | null = null;

  const clearPending = () => {
    pendingToolExecutions = [];
    pendingThinking = [];
  };
  const flushPendingToolExecutions = () => {
    if (pendingToolExecutions.length === 0) return;
    const last = messages[messages.length - 1];
    const thinking = joinThinking(pendingThinking);
    if (last?.role === "assistant") {
      messages[messages.length - 1] = {
        ...last,
        ...(thinking ? { thinking: joinThinking([last.thinking, thinking]) } : {}),
        toolExecutions: [
          ...(last.toolExecutions ?? []),
          ...pendingToolExecutions,
        ],
      };
    } else {
      messages.push({
        role: "assistant",
        content: "",
        ...(thinking ? { thinking } : {}),
        toolExecutions: pendingToolExecutions,
        timestamp: pendingToolExecutions.reduce(
          (latest, execution) => Math.max(latest, execution.completedAt ?? execution.startedAt),
          0,
        ),
      });
    }
    clearPending();
  };
  const toolCallKey = (requestId: string, toolCallId: string): string =>
    `${requestId}\0${toolCallId}`;

  const objectArgs = (value: unknown): Record<string, unknown> | undefined => {
    if (isObject(value)) return value;
    if (typeof value !== "string" || !value.trim()) return undefined;
    try {
      const parsed: unknown = JSON.parse(value);
      return isObject(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  };

  const resolveToolLabel = (tool: string, agent?: string): string => {
    if (tool === "sub_agent" && agent) return agentLabels[agent] ?? agent;
    return toolLabels[tool] ?? tool;
  };

  const hasCompletedPlayTool = (executions: ReadonlyArray<ToolExecution>): boolean =>
    executions.some((execution) =>
      execution.status === "completed"
      && (execution.tool === "play_start" || execution.tool === "play_step" || execution.tool === "play_revise")
    );

  const rememberToolCalls = (event: MessageEvent, raw: Record<string, unknown>) => {
    for (const block of contentBlocks(raw)) {
      if (!isObject(block) || block.type !== "toolCall") continue;
      if (typeof block.id !== "string" || !block.id) continue;
      const tool = typeof block.name === "string" && block.name ? block.name : "tool";
      const args = objectArgs(block.arguments);
      toolCalls.set(toolCallKey(event.requestId, block.id), {
        id: block.id,
        tool,
        ...(args ? { args } : {}),
        timestamp: event.timestamp,
      });
    }
  };

  const toolExecutionFromResult = (event: MessageEvent): ToolExecution | null => {
    const raw = event.message as Record<string, unknown>;
    if (!isObject(raw)) return null;
    const toolCallId = typeof raw.toolCallId === "string"
      ? raw.toolCallId
      : typeof event.toolCallId === "string"
        ? event.toolCallId
        : "";
    if (!toolCallId) return null;

    const call = toolCalls.get(toolCallKey(event.requestId, toolCallId));
    const tool = typeof raw.toolName === "string" && raw.toolName
      ? raw.toolName
      : call?.tool ?? "tool";
    const args = call?.args;
    const agent = tool === "sub_agent" && typeof args?.agent === "string"
      ? args.agent
      : undefined;
    const text = textFromContent(raw.content).trim();
    const isError = raw.isError === true;
    const details = raw.details;

    return {
      id: toolCallId,
      tool,
      ...(agent ? { agent } : {}),
      label: resolveToolLabel(tool, agent),
      status: isError ? "error" : "completed",
      ...(args ? { args } : {}),
      ...(isError
        ? { error: text.slice(0, 500) || "Tool execution failed" }
        : text
          ? { result: text.slice(0, 200) }
          : {}),
      ...(details !== undefined ? { details } : {}),
      startedAt: call?.timestamp ?? event.timestamp,
      completedAt: event.timestamp,
    };
  };

  for (const event of events) {
    const raw = event.message as Record<string, unknown>;
    if (activeRequestId !== event.requestId) {
      flushPendingToolExecutions();
      activeRequestId = event.requestId;
      clearPending();
    }

    if (event.role === "assistant" && isObject(raw)) {
      rememberToolCalls(event, raw);
      const currentThinking = thinkingFromContent(raw.content);
      const currentText = textFromContent(raw.content).trim();
      const legacyToolExecutions = event.legacyDisplay?.toolExecutions as ToolExecution[] | undefined;
      const hasLegacyDisplay = !!currentThinking || !!event.legacyDisplay?.thinking || !!legacyToolExecutions?.length;
      if (
        pendingToolExecutions.length > 0
        && !hasCompletedPlayTool(pendingToolExecutions)
        && !currentText
        && !currentThinking
        && !hasToolCallContent(raw)
        && !hasLegacyDisplay
      ) {
        // Empty terminal assistant messages only close the model turn. Keep
        // non-play tool results pending so they attach to the previous prose
        // message; play results are intentionally restored as standalone cards.
        continue;
      }
      const message = messageEventToInteractionMessage(
        event,
        pendingToolExecutions.length > 0 ? pendingToolExecutions : undefined,
        pendingThinking.length > 0 ? pendingThinking : undefined,
        { suppressAssistantText: hasCompletedPlayTool(pendingToolExecutions) },
      );
      if (message) {
        messages.push(message);
        clearPending();
      } else if (hasToolCallContent(raw) && currentThinking) {
        pendingThinking.push(currentThinking);
      }
      continue;
    }

    if (event.role === "toolResult") {
      const execution = toolExecutionFromResult(event);
      if (execution) pendingToolExecutions.push(execution);
      continue;
    }

    clearPending();
    const message = messageEventToInteractionMessage(event);
    if (message) messages.push(message);
  }

  flushPendingToolExecutions();
  return messages;
}

export async function deriveBookSessionFromTranscript(
  projectRoot: string,
  sessionId: string,
): Promise<BookSession | null> {
  const events = await readTranscriptEvents(projectRoot, sessionId);
  if (events.length === 0) return null;

  const created = events.find((event) => event.type === "session_created");
  let bookId = created?.type === "session_created" ? created.bookId : null;
  let sessionKind = created?.type === "session_created" ? created.sessionKind : undefined;
  let playMode: PlayMode | undefined = created?.type === "session_created" ? created.playMode : undefined;
  let creationStrategy: CreationStrategy | undefined = created?.type === "session_created" ? created.creationStrategy : undefined;
  let title = created?.type === "session_created" ? created.title : null;
  const createdAt = created?.type === "session_created"
    ? created.createdAt
    : events[0]?.timestamp ?? Date.now();
  const latestActivityTimestamp = events.reduce((max, event) => {
    if (event.type === "session_created" || event.type === "session_metadata_updated") {
      return Math.max(max, event.updatedAt);
    }
    return Math.max(max, event.timestamp);
  }, 0);
  let updatedAt = created?.type === "session_created"
    ? created.updatedAt
    : events[events.length - 1]?.timestamp ?? createdAt;
  updatedAt = Math.max(updatedAt, latestActivityTimestamp);

  for (const event of events) {
    if (event.type !== "session_metadata_updated") continue;
    if ("bookId" in event && event.bookId !== undefined) bookId = event.bookId;
    if ("sessionKind" in event && event.sessionKind !== undefined) sessionKind = event.sessionKind;
    if ("playMode" in event && event.playMode !== undefined) playMode = event.playMode;
    if ("creationStrategy" in event && event.creationStrategy !== undefined) creationStrategy = event.creationStrategy;
    if ("title" in event && event.title !== undefined) title = event.title;
    updatedAt = Math.max(updatedAt, event.updatedAt);
  }

  const messages = messageEventsToInteractionMessages(committedMessageEvents(events));

  if (title === null) {
    title = firstUserMessageTitle(messages);
  }

  return BookSessionSchema.parse({
    sessionId,
    bookId,
    sessionKind,
    playMode,
    creationStrategy,
    title,
    messages,
    draftRounds: [],
    events: [],
    createdAt,
    updatedAt,
  });
}
