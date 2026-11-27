import { guardedStreamSimple } from "./runtime/model-stream.js";
import { runRuntimeSession, type PreparedRuntimeSession, type RuntimeDomainTurn } from "./runtime/loop.js";
import { continuedAssistantText } from "./runtime/transcript.js";
import type { CapabilitySkillManifest } from "../skills/types.js";
import { resolveSessionSkills } from "./session-skill-freeze.js";
import type { SelectedNovelSource } from "../creation-loop/source-template-selection.js";
import {
  composeBookSessionContext,
  createBookHistoryCompressionTransform,
  createTurnContextAnchors,
  type BookHistoryCompressionOptions,
} from "./book-history-compression.js";
import { randomUUID } from "node:crypto";
import { ROOT_CONVERSATION_ID, createSession, defineDoc, type Conversation } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { SkoobRuntimeDoc } from "./runtime/durable-agent.js";
import { PostgresDurableStorage } from "./runtime/durable-storage.js";
import { requirePool } from "../db/pool.js";
import { currentUserId } from "../llm/credential-port.js";
import type { GeneralContextCompaction } from "@skoob/memory/context";
import { GeneralAgentError } from "../db/general-agent-store.js";
import type { Agent, AgentEvent, AgentMessage, AgentTool, AgentOptions } from "@earendil-works/pi-agent-core";
import { getModel, getEnvApiKey } from "@earendil-works/pi-ai/compat";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type {
  Model,
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Context as PiContext,
  ImageContent,
  Message,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type { PipelineRunner } from "../pipeline/runner.js";
import { withLlmCallScope } from "../llm/call-log.js";
import { buildAgentSystemPrompt } from "./agent-system-prompt.js";
import {
  createListChaptersTool,
  createPatchChapterTextTool,
  createReadChapterTool,
  createReplaceChapterTextTool,
  createRenameEntityTool,
  createReadTool,
  createGrepTool,
  createLsTool,
  createWriteTruthFileTool,
  createShortFictionRunTool,
  createGenerateCoverTool,
  createPlayEditTool,
  createPlayReviseTool,
  createPlayStartTool,
  createPlayStepTool,
  createProposeActionTool,
  createInteractiveFilmCreationTool,
  createTranslationCreateTool,
  createIngestMaterialTool,
  createRetrieveMaterialTool,
  createLoadSkillBodyTool,
} from "./agent-tools.js";
import { createFilmAuthoringTools, filmLLMDepsFromClient } from "./film-authoring-tools.js";
import { createBookContextPlanner } from "./context-transform.js";
import {
  appendTranscriptEvents,
  readTranscriptEvents,
} from "../interaction/session-transcript.js";
import {
  TOOL_RESULT_BRIDGE_TEXT,
  adaptRestoredAgentMessagesForModel,
  appendRestoredHistoryBoundary,
  restoreAgentMessagesFromTranscript,
  restoreAgentMessagesFromTranscriptEvents,
} from "../interaction/session-transcript-restore.js";
import type { TranscriptEvent, TranscriptRole } from "../interaction/session-transcript-schema.js";
import type { PlayMode, SessionKind } from "../interaction/session.js";
import type { ActionPayload, ActionSource, RequestedIntent } from "../interaction/action-envelope.js";
import type { ContextCompressionCallback } from "../models/context-compression.js";
import { createSkillRegistry, loadConfiguredCapabilitySkills } from "../skills/index.js";
import { skillReferenceId } from "../skills/registry.js";
import { createTianwangNovelSkillAgentTools } from "../tianwang/novel-skill-tools.js";
import type { TianwangNovelSkillTools } from "../tianwang/novel-skill.js";
import { assertSafeBookId } from "../utils/book-id.js";
import { PlayStore } from "../play/play-store.js";
import { isLlmStubEnabled, stubAgentStream } from "./llm-stub.js";
import { runGeneralAgentSession, type GeneralRuntimeConfig } from "./general/runtime.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AgentSessionConfig {
  /** Compatibility protocol handoff, checked only after the original turn queue drains. */
  canonicalSession?: () => Promise<AgentSessionResult | null>;
  /** Durable general conversations supply their own owned context and checkpoints. */
  general?: Omit<GeneralRuntimeConfig, "model" | "sessionId" | "apiKey" | "streamFn"> & { streamFn?: GeneralRuntimeConfig["streamFn"] };
  /** Unique session identifier (typically the BookSession id). */
  sessionId: string;
  /** Host-assigned identity for this turn; defaults to a fresh UUID. */
  requestId?: string;
  /** Book ID, or null if in "new book" mode. */
  bookId: string | null;
  /** Studio conversation surface. Used to narrow the visible tools. */
  sessionKind?: SessionKind;
  /** Play interaction mode chosen by the player at launch (guided = choice-only, open = free text). */
  playMode?: PlayMode;
  /** Where this turn came from. Button/slash turns can execute confirmed production actions. */
  actionSource?: ActionSource;
  /** Explicit user-confirmed action requested by the UI/command surface. */
  requestedIntent?: RequestedIntent;
  /** Structured execution arguments confirmed by the UI/command surface. */
  actionPayload?: ActionPayload;
  /** User/UI-forced capability skills for this turn, e.g. @open-world-play. */
  requestedSkills?: ReadonlyArray<string>;
  selectedSkillAssetIds?: ReadonlyArray<string>;
  selectedSkillVersions?: Readonly<Record<string, number>>;
  /** Server-authorized published templates explicitly selected for this turn. */
  selectedTemplateSkills?: ReadonlyArray<CapabilitySkillManifest>;
  selectedNovelSources?: readonly SelectedNovelSource[];
  selectedResourceTemplateIds?: ReadonlyArray<string>;
  /** Capability skills explicitly disabled for this turn. */
  disabledSkills?: ReadonlyArray<string>;
  /** Language for the system prompt. */
  language: string;
  /**
   * 归属用户（审计：后台任务的 llm_call_log.owner_user_id 恒 null）。入口知道归属时
   * 传入，随 withLlmCallScope 落到每次物理调用的账本行；缺省回落到请求身份。
   */
  ownerUserId?: string;
  /** Display name supplied by the authenticated host, persisted with this turn. */
  userName?: string;
  /** PipelineRunner for sub-agent tool delegation. */
  pipeline: PipelineRunner;
  /** 小说 Skill 查询端（全进程共用一个，studio 装配）：母本查询工具按它的索引目录到原处取数。 */
  novelSkillService?: TianwangNovelSkillTools;
  /** 会话额外工具(server 注入——七步编排 novel_pipeline_* 等 Agent 可调度的引擎工具)。 */
  readonly extraTools?: ReadonlyArray<AgentTool>;
  /** Append request-scoped tools after the original registry is ready, on each turn. */
  prepareExtraTools?: (
    preparedTools: ReadonlyArray<AgentTool>,
    request: AgentSessionRequestInfo,
  ) => ReadonlyArray<AgentTool> | Promise<ReadonlyArray<AgentTool>>;
  /** Called only after the original tool-result message is durably saved. Failures are logged, not replayed. */
  onToolResultPersisted?: (receipt: AgentToolResultReceipt) => void | Promise<void>;
  /** Project root directory (books/ lives under this). */
  projectRoot: string;
  /** pi-ai Model to use, or provider+modelId to resolve via getModel. */
  model: Model<Api> | { provider: string; modelId: string };
  /** Optional API key. When omitted, falls back to env-based key lookup. */
  apiKey?: string;
  /** Allow the read tool to read absolute paths outside projectRoot/books. Defaults to false; set SKOOB_AGENT_ALLOW_SYSTEM_READ=1 to enable. */
  allowSystemFileRead?: boolean;
  /** Optional listener for streaming events (for SSE forwarding). */
  onEvent?: (event: AgentEvent) => void;
  /** Optional listener for context compression lifecycle events. */
  onContextCompression?: ContextCompressionCallback;
  /** Attachments uploaded with this user turn. Text is injected as protected user context; images use pi-ai ImageContent. */
  attachments?: ReadonlyArray<AgentSessionAttachment>;
  /**
   * Status block for a production task running in the background of this session
   * (e.g. a confirmed short-fiction run). Appended to the system prompt so the
   * agent can answer progress questions instead of claiming nothing is running.
   * Resolved anew for each turn so the prompt stays current.
   */
  backgroundTaskContext?: string;
  /**
   * 能力资产引用上下文(斜杠菜单勾选的流派/分类模板——server 从图谱解析内容后
   * 作为本轮创作的事实参考)。易变内容后置：锚在本轮用户消息之前注入，不进 system、
   * 不参与缓存驱逐（此前它一变就重写 system 首段并逐出整个 Agent）。
   */
  capabilityContext?: string;
  /**
   * Remove book/artifact-mutating production tools from this turn's tool table
   * (a confirmed production task is already running in this session, so a
   * parallel chat turn must not mutate the same book concurrently). Read-style
   * tools, research/material tools, and propose_action stay available —
   * confirmed actions started via propose_action are gated host-side anyway.
   * Resolved anew for each turn so the tool table stays current.
   */
  suppressProductionTools?: boolean;
}

export interface AgentSessionRequestInfo {
  readonly requestId: string;
  readonly sessionId: string;
  readonly bookId: string | null;
  readonly sessionKind: SessionKind;
}

export interface AgentToolResultReceipt {
  readonly requestId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly result: ToolResultMessage;
}

export interface AgentSessionResult {
  /** Extracted text from the final assistant message. */
  responseText: string;
  /** Full raw Agent conversation history. */
  messages: AgentMessage[];
  /** Upstream model error surfaced by pi-agent-core, if the final assistant turn failed. */
  errorMessage?: string;
}

export interface AgentSessionAttachment {
  readonly id: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly size: number;
  readonly storedPath?: string;
  readonly text?: string;
  readonly image?: {
    readonly data: string;
    readonly mimeType: string;
  };
}

// ---------------------------------------------------------------------------
// Active invocations only. Durable Pi storage owns history and recovery.
// ---------------------------------------------------------------------------
const BookContextDoc = defineDoc<{ compaction: { [K in keyof GeneralContextCompaction]: GeneralContextCompaction[K] } | null }>({
  kind: "skoob.book-context", version: 1, scope: "conversation", history: "latest", fork: "current",
  initial: () => ({ compaction: null }),
});
const activeSessions = new Map<string, { sessionId: string; controller: AbortController }>();
const agentSessionQueues = new Map<string, Promise<void>>();
const EMPTY_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolveModel(spec: AgentSessionConfig["model"]): Model<Api> {
  if (!spec) {
    throw new Error("Model is required but was undefined. Check LLM configuration.");
  }
  if (typeof spec === "object" && "id" in spec && "api" in spec) {
    // Already a Model object.
    return spec as Model<Api>;
  }
  const { provider, modelId } = spec as { provider: string; modelId: string };
  if (!provider || !modelId) {
    throw new Error(`Invalid model spec: provider=${provider}, modelId=${modelId}`);
  }
  return getModel(provider as any, modelId as any);
}

function envFlagEnabled(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  if (value === "1" || value.toLowerCase() === "true") return true;
  if (value === "0" || value.toLowerCase() === "false") return false;
  return defaultValue;
}

function sessionQueueKey(projectRoot: string, sessionId: string): string {
  return `${projectRoot}\0${sessionId}`;
}

/**
 * 是不是「落了盘但没内联」的长文本（拆书原件典型形态）。
 *
 * 判据：文本类文件却没有 text 字段——宿主只在超过内联上限时才这么存。
 */
function isLongTextUpload(attachment: AgentSessionAttachment): boolean {
  if (attachment.text || attachment.image) return false;
  const mime = (attachment.mimeType ?? "").toLowerCase();
  const name = (attachment.filename ?? "").toLowerCase();
  return mime.startsWith("text/")
    || [".txt", ".md", ".markdown"].some((ext) => name.endsWith(ext));
}

export function buildAttachmentUserBlock(attachments: ReadonlyArray<AgentSessionAttachment> | undefined, language: string): string {
  if (!attachments?.length) return "";
  const isEn = language === "en";
  const lines = [
    isEn
      ? "\n\n## Uploaded Files (host-provided, user-authorized)"
      : "\n\n## 用户上传文件（宿主已接收，用户授权本轮使用）",
  ];
  for (const attachment of attachments) {
    lines.push(`\n### ${attachment.filename}`);
    lines.push(`- id: ${attachment.id}`);
    lines.push(`- mime: ${attachment.mimeType || "application/octet-stream"}`);
    lines.push(`- size: ${attachment.size}`);
    if (attachment.storedPath) lines.push(`- stored_path: ${attachment.storedPath}`);
    if (attachment.text) {
      lines.push(isEn ? "\nContent:" : "\n内容：");
      lines.push("```");
      lines.push(attachment.text);
      lines.push("```");
    } else if (attachment.image) {
      lines.push(isEn ? "- image: attached as multimodal input" : "- 图片：已作为多模态输入附加");
    } else if (isLongTextUpload(attachment)) {
      /**
       * 长篇 TXT（拆书原件）是**故意**不注入正文的——整本小说塞进提示词会撑爆
       * 上下文。但此前这里和「不支持的 MIME」共用一句「暂未配置文本抽取器」，
       * Agent 读到会以为这文件根本用不了，于是不去调拆书工具，用户扔进来的小说
       * 就石沉大海。这里要说清楚：内容在盘上，按文件名交给工具去读。
       */
      lines.push(isEn
        ? "- content: full text stored on disk (too long to inline). To deconstruct this novel, "
          + `call tianwang_deconstruct_source with fileName: "${attachment.filename}".`
        : "- 内容：全文已落盘（过长，未内联）。要拆解这本小说，调用 "
          + `tianwang_deconstruct_source 并传 fileName: "${attachment.filename}"。`);
    } else {
      lines.push(isEn
        ? "- content: stored only; no extractor is available for this MIME type yet"
        : "- 内容：已保存；当前 MIME 类型暂未配置文本抽取器");
    }
  }
  return lines.join("\n");
}

function attachmentImages(attachments: ReadonlyArray<AgentSessionAttachment> | undefined): ImageContent[] {
  return (attachments ?? [])
    .filter((attachment) => attachment.image)
    .map((attachment) => ({
      type: "image",
      data: attachment.image!.data,
      mimeType: attachment.image!.mimeType,
    }));
}

function localAssistantStopStream(model: Model<Api>): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: EMPTY_USAGE,
    stopReason: "stop",
    timestamp: Date.now(),
  };
  queueMicrotask(() => {
    stream.push({ type: "done", reason: "stop", message });
    stream.end(message);
  });
  return stream;
}

export function isTerminalProductionToolName(toolName: unknown): boolean {
  return toolName === "propose_action"
    || toolName === "short_fiction_run"
    || toolName === "interactive_film_create"
    || toolName === "generate_cover"
    || toolName === "play_start"
    || toolName === "play_edit"
    || toolName === "play_revise"
    || toolName === "play_step";
}

function hasUnansweredTerminalToolResult(messages: AgentMessage[]): boolean {
  let assistantTextAfterTool = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || typeof message !== "object" || !("role" in message)) continue;
    const role = (message as { role?: unknown }).role;
    if (role === "user") return false;
    if (role === "assistant") {
      const text = extractTextFromAssistant(message as AssistantMessage).trim();
      if (text) assistantTextAfterTool = true;
      continue;
    }
    if (role !== "toolResult") continue;
    const toolName = (message as { toolName?: unknown }).toolName;
    const isError = (message as { isError?: unknown }).isError;
    if (isTerminalProductionToolName(toolName) && isError !== true) {
      return !assistantTextAfterTool;
    }
  }
  return false;
}

export async function runInAgentSessionQueue<T>(
  projectRoot: string,
  sessionId: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = sessionQueueKey(projectRoot, sessionId);
  const previous = agentSessionQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.catch(() => undefined).then(() => gate);
  agentSessionQueues.set(key, queued);

  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (agentSessionQueues.get(key) === queued) {
      agentSessionQueues.delete(key);
    }
  }
}



function transcriptRoleForMessage(message: AgentMessage): TranscriptRole | null {
  if (!message || typeof message !== "object" || !("role" in message)) return null;
  const role = (message as { role?: unknown }).role;
  return role === "user" || role === "assistant" || role === "toolResult" || role === "system"
    ? role
    : null;
}

function firstToolCallId(message: AgentMessage): string | undefined {
  if (!message || typeof message !== "object" || !("content" in message)) return undefined;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  const block = content.find(
    (item): item is { type: "toolCall"; id: string } =>
      !!item &&
      typeof item === "object" &&
      (item as { type?: unknown }).type === "toolCall" &&
      typeof (item as { id?: unknown }).id === "string",
  );
  return block?.id;
}

function toolCallIdForMessage(message: AgentMessage): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  if ((message as { role?: unknown }).role === "toolResult") {
    const toolCallId = (message as { toolCallId?: unknown }).toolCallId;
    return typeof toolCallId === "string" && toolCallId.length > 0 ? toolCallId : undefined;
  }
  return firstToolCallId(message);
}

function messageTimestamp(message: AgentMessage): number {
  if (message && typeof message === "object") {
    const timestamp = (message as { timestamp?: unknown }).timestamp;
    if (typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp >= 0) {
      return Math.floor(timestamp);
    }
  }
  return Date.now();
}

async function ensureSessionCreatedEvent(
  projectRoot: string,
  sessionId: string,
  bookId: string | null,
  sessionKind?: SessionKind,
): Promise<void> {
  await appendTranscriptEvents(projectRoot, sessionId, ({ hasSessionCreated, nextSeq }) => {
    if (hasSessionCreated) return [];

    const now = Date.now();
    return [{
      type: "session_created",
      version: 1,
      sessionId,
      seq: nextSeq,
      timestamp: now,
      bookId,
      ...(sessionKind ? { sessionKind } : {}),
      title: null,
      createdAt: now,
      updatedAt: now,
    }];
  });
}

async function appendAgentTranscriptEvent(
  projectRoot: string,
  sessionId: string,
  buildEvent: (seq: number) => TranscriptEvent,
): Promise<TranscriptEvent> {
  const events = await appendTranscriptEvents(projectRoot, sessionId, ({ nextSeq }) => [
    buildEvent(nextSeq),
  ]);
  const event = events[0];
  if (!event) throw new Error(`Failed to append transcript event for session "${sessionId}"`);
  return event;
}

/**
 * Extract readable text from an AssistantMessage's content array.
 * Filters out tool-call blocks; concatenates text blocks.
 */
function extractTextFromAssistant(msg: AssistantMessage): string {
  return msg.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("");
}

function looksLikeUnsavedChapterProse(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 800) return false;
  if (looksLikeChapterRevisionPlan(trimmed)) return false;
  return /(^|\n)\s{0,3}#{1,3}\s*(?:第\s*[0-9一二三四五六七八九十百千]+\s*章|Chapter\s+\d+)/i.test(trimmed);
}

function looksLikeChapterRevisionPlan(text: string): boolean {
  const headingLines = text
    .split(/\n+/)
    .filter((line) => /^\s{0,3}#{1,3}\s*(?:第\s*[0-9一二三四五六七八九十百千]+\s*章|Chapter\s+\d+)/i.test(line))
    .slice(0, 8);
  if (headingLines.length === 0) return false;
  const planSignals = [
    /修改指令|修订指令|重写指令|执行指令|改稿指令|具体修改|修改方案|修订方案|重写方案/,
    /问题|目标|处理方式|调整|建议|要求|保留|删除|新增|强化|弱化/,
    /revision brief|revision plan|rewrite plan|edit instruction|actionable instruction|change request/i,
  ];
  return headingLines.some((line) => planSignals.some((signal) => signal.test(line)))
    || planSignals.some((signal) => signal.test(text.slice(0, 1200)));
}

function lastAssistantMessage(messages: AgentMessage[]): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && typeof msg === "object" && "role" in msg && (msg as { role?: unknown }).role === "assistant") {
      return msg as AssistantMessage;
    }
  }
  return undefined;
}

function assistantErrorMessage(message: AssistantMessage | undefined): string | undefined {
  return message &&
    (message.stopReason === "error" || message.stopReason === "aborted") &&
    message.errorMessage
      ? message.errorMessage
      : undefined;
}

function convertAgentMessagesForModel(messages: AgentMessage[], model: Model<Api>): Message[] {
  const llmMessages = messages.flatMap((message): Message[] => {
    if (!message || typeof message !== "object" || !("role" in message)) return [];
    const raw = message as { role?: unknown; content?: unknown };
    if (raw.role === "system" || raw.role === "user" || raw.role === "assistant" || raw.role === "toolResult") {
      return [message as Message];
    }
    return [];
  });

  const candidate = model as { api?: unknown; baseUrl?: unknown };
  // Skoob's internal `toolResult` role is not part of the OpenAI Chat Completions spec.
  // Many openai-completions upstreams (Google, and kkaiapi/DeepSeek-Pro-style gateways) reject
  // it outright — which surfaces as an opaque "503 provider temporarily unavailable" — so fold
  // tool results into a plain user message for EVERY openai-completions endpoint, not just Google.
  // Anthropic-format endpoints (MiniMax / 百炼) handle tool results natively and are left untouched.
  const isOpenAICompletionsCompatible = candidate.api === "openai-completions";
  if (!isOpenAICompletionsCompatible) return llmMessages;

  const converted: Message[] = [];
  const pushToolResultsAsUser = (toolResults: ToolResultMessage[]) => {
    const lines = toolResults.flatMap((result) => {
      const content = result.content
        .map((block) => block.type === "text" ? block.text : "[image]")
        .filter(Boolean)
        .join("\n")
        .trim() || "(empty tool result)";
      return [`- ${result.toolName} (${result.toolCallId}):`, content];
    });
    converted.push({
      role: "user",
      content: [
        "[Tool results]",
        ...lines,
        "Use these tool results to answer the active user request. If a tool failed, explain the failure and choose the next useful action.",
      ].join("\n"),
      timestamp: toolResults.reduce(
        (max, result) => Math.max(max, messageTimestamp(result as AgentMessage)),
        0,
      ) || Date.now(),
    });
  };

  for (let i = 0; i < llmMessages.length; i++) {
    const message = llmMessages[i];

    if (message.role === "assistant") {
      const textContent = message.content.filter(
        (block): block is { type: "text"; text: string } =>
          block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0,
      );
      if (
        textContent.length === 1 &&
        message.content.length === 1 &&
        textContent[0].text.trim() === TOOL_RESULT_BRIDGE_TEXT
      ) {
        continue;
      }

      const toolCallIds = new Set<string>();
      for (const block of message.content) {
        if (block.type === "toolCall" && typeof block.id === "string" && block.id.length > 0) {
          toolCallIds.add(block.id);
        }
      }
      if (toolCallIds.size === 0) {
        converted.push(message);
        continue;
      }

      if (textContent.length > 0) {
        converted.push({ ...message, content: textContent });
      }

      const toolResults: ToolResultMessage[] = [];
      let nextIndex = i + 1;
      while (nextIndex < llmMessages.length) {
        const next = llmMessages[nextIndex];
        if (next.role !== "toolResult" || !toolCallIds.has(next.toolCallId)) break;
        toolResults.push(next);
        nextIndex += 1;
      }

      if (toolResults.length > 0) {
        pushToolResultsAsUser(toolResults);
        i = nextIndex - 1;
      }
      continue;
    }

    if (message.role === "toolResult") {
      pushToolResultsAsUser([message]);
      continue;
    }

    converted.push(message);
  }

  return converted;
}

/**
 * Extract thinking/reasoning text from an AssistantMessage's content array.
 */
function extractThinkingFromAssistant(msg: AssistantMessage): string {
  return msg.content
    .filter((c: any) => c.type === "thinking")
    .map((c: any) => c.thinking ?? "")
    .join("");
}

/**
 * Convert plain `{ role, content }` messages (from BookSession disk storage)
 * back into pi-agent AgentMessage format so they can be loaded into an Agent.
 */
function plainToAgentMessages(
  plain: Array<{ role: string; content: string }>,
): AgentMessage[] {
  return plain.map((m) => {
    const ts = Date.now();
    if (m.role === "user") {
      return { role: "user", content: m.content, timestamp: ts } satisfies UserMessage;
    }
    // For stored assistant messages we only have the text.
    // Re-wrap as a minimal AssistantMessage with a single TextContent.
    return {
      role: "assistant",
      content: [{ type: "text", text: m.content }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "unknown",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: ts,
    } satisfies AssistantMessage;
  });
}

/**
 * Flatten the Agent's in-memory messages to plain `{ role, content }` pairs
 * suitable for BookSession persistence.
 */
function agentMessagesToPlain(
  messages: AgentMessage[],
): Array<{ role: string; content: string; thinking?: string }> {
  const out: Array<{ role: string; content: string; thinking?: string }> = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || !("role" in msg)) continue;

    const m = msg as { role: string; [k: string]: any };

    if (m.role === "user") {
      const content = typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content
              .filter((c: any) => c.type === "text")
              .map((c: any) => c.text)
              .join("")
          : "";
      if (content) out.push({ role: "user", content });
    } else if (m.role === "assistant") {
      const text = extractTextFromAssistant(m as AssistantMessage);
      const thinking = extractThinkingFromAssistant(m as AssistantMessage);
      if (text || thinking) {
        const entry: { role: string; content: string; thinking?: string } = { role: "assistant", content: text };
        if (thinking) entry.thinking = thinking;
        out.push(entry);
      }
    }
    // ToolResult messages are internal; skip them for persistence.
  }
  return out;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * 会创建/修改书籍与产物的生产工具。suppressProductionTools 为 true（同会话
 * 有后台生产任务在运行）时从工具表剔除；read/grep/ls、research/material 与
 * propose_action 保留——propose_action 引发的确认任务在 host 侧另有单任务闸门。
 */
const PRODUCTION_MUTATION_TOOL_NAMES = new Set([
  "generate_cover",
  "write_truth_file",
  "rename_entity",
  "patch_chapter_text",
  "replace_chapter_text",
]);

function createAgentToolsForMode(params: {
  readonly pipeline: PipelineRunner;
  readonly bookId: string | null;
  readonly sessionId: string;
  readonly sessionKind: SessionKind;
  readonly actionSource: NonNullable<AgentSessionConfig["actionSource"]>;
  readonly requestedIntent: AgentSessionConfig["requestedIntent"];
  readonly actionPayload: AgentSessionConfig["actionPayload"];
  readonly projectRoot: string;
  readonly allowSystemFileRead: boolean;
  readonly language: string;
  readonly playMode?: "open" | "guided";
  readonly playWorldExists: boolean;
  readonly novelSkillIds: ReadonlyArray<string>;
  readonly selectedNovelSources?: readonly SelectedNovelSource[];
  readonly selectedResourceTemplateIds?: ReadonlyArray<string>;
  readonly novelSkillService?: TianwangNovelSkillTools;
  /** Skill registry for load_skill_body tool (two-stage skill injection). */
  readonly skillRegistry?: ReturnType<typeof createSkillRegistry>;
  readonly selectedSkillIds?: ReadonlySet<string>;
}) {
  const lang = params.language === "en" ? "en" : "zh";
  const loadSkillTool = params.skillRegistry
    ? createLoadSkillBodyTool({ registry: params.skillRegistry, selectedSkillIds: params.selectedSkillIds, language: lang })
    : undefined;
  const proposalTool = createProposeActionTool(lang, {
    sameSession: params.sessionKind !== "chat",
    selectedTemplateIds: params.novelSkillIds,
    selectedNovelSources: params.selectedNovelSources,
    selectedResourceTemplateIds: params.selectedResourceTemplateIds,
  });
  const materialTool = createIngestMaterialTool(params.projectRoot);
  const materialRetrievalTool = createRetrieveMaterialTool(params.projectRoot);
  const novelSkillTools = createTianwangNovelSkillAgentTools({
    allowedSkillIds: params.novelSkillIds,
    ...(params.novelSkillService ? { service: params.novelSkillService } : {}),
    ...(params.bookId ? {
      onReferencePlanned: async (artifact: unknown) => {
        const { getBookPersistence } = await import("../state/book-persistence.js");
        const { REFERENCE_PLAN_PATH } = await import("../agents/creation-foundation.js");
        await getBookPersistence().putFile(params.bookId!, REFERENCE_PLAN_PATH, JSON.stringify(artifact, null, 2));
      },
    } : {}),
  });
  const isConfirmed = (
    intent: NonNullable<AgentSessionConfig["requestedIntent"]>,
  ): boolean => {
    return (params.actionSource === "button" || params.actionSource === "slash")
      && params.requestedIntent === intent;
  };

  if (params.sessionKind === "chat") {
    if (isConfirmed("translation_create")) {
      return [createTranslationCreateTool(params.projectRoot, { actionPayload: params.actionPayload })];
    }
    return [proposalTool, materialTool, materialRetrievalTool, ...novelSkillTools, ...(loadSkillTool ? [loadSkillTool] : [])];
  }

  if (params.sessionKind === "short") {
    if (isConfirmed("short_run")) {
      return [createShortFictionRunTool(params.pipeline, params.projectRoot, { actionPayload: params.actionPayload, language: lang })];
    }
    if (isConfirmed("generate_cover")) {
      return [createGenerateCoverTool(params.projectRoot, { actionPayload: params.actionPayload })];
    }
    return [proposalTool, materialTool, materialRetrievalTool, ...(loadSkillTool ? [loadSkillTool] : [])];
  }

  if (params.sessionKind === "interactive-film") {
    if (isConfirmed("interactive_film_create")) {
      return [createInteractiveFilmCreationTool(params.pipeline, params.projectRoot, { actionPayload: params.actionPayload, language: lang })];
    }
    return [proposalTool, materialTool, materialRetrievalTool, ...(loadSkillTool ? [loadSkillTool] : [])];
  }

  if (params.sessionKind === "interactive-film-authoring") {
    const projectId = params.bookId;
    if (!projectId) {
      throw new Error("interactive-film-authoring session requires a non-null bookId");
    }
    const agentCtx = params.pipeline.createAgentContext("film-authoring", projectId);
    const llm = filmLLMDepsFromClient(agentCtx.client, agentCtx.model);
    return [...createFilmAuthoringTools({
      projectRoot: params.projectRoot,
      projectId,
      llm,
      proposeActionTool: proposalTool,
      confirmedIntent: params.requestedIntent,
      language: lang,
    }), ...(loadSkillTool ? [loadSkillTool] : [])];
  }


  if (params.sessionKind === "play") {
    if (isConfirmed("play_start")) {
      return [createPlayStartTool(params.pipeline, params.projectRoot, params.sessionId, params.playMode, { actionPayload: params.actionPayload })];
    }
    if (params.playWorldExists) {
      return [
        createPlayEditTool(params.projectRoot, params.sessionId, lang),
        createPlayReviseTool(params.pipeline, params.projectRoot, params.sessionId, { language: lang }),
        createPlayStepTool(params.pipeline, params.projectRoot, params.sessionId, { language: lang }),
        materialTool,
        materialRetrievalTool,
        ...(loadSkillTool ? [loadSkillTool] : []),
      ];
    }
    return [proposalTool, materialTool, materialRetrievalTool, ...(loadSkillTool ? [loadSkillTool] : [])];
  }

  if (params.sessionKind === "book-create" && !params.bookId) {
    // 建书只走创作流程：确认卡由 host 接管启动。
    return [proposalTool, materialTool, materialRetrievalTool, ...(loadSkillTool ? [loadSkillTool] : [])];
  }

  if (!params.bookId) {
    return [];
  }

  // 写章节只走创作流程（novel_pipeline_* 由 studio 注入）；这里只留读、定点改、封面与资料工具。
  const bookTools = [
    createGenerateCoverTool(params.projectRoot, { actionPayload: params.actionPayload }),
    createReadTool(params.projectRoot, { allowSystemPaths: params.allowSystemFileRead, activeBookId: params.bookId }),
    createWriteTruthFileTool(params.pipeline, params.projectRoot, params.bookId),
    createRenameEntityTool(params.pipeline, params.projectRoot, params.bookId),
    createListChaptersTool(params.pipeline, params.projectRoot, params.bookId),
    createReadChapterTool(params.pipeline, params.projectRoot, params.bookId),
    createPatchChapterTextTool(params.pipeline, params.projectRoot, params.bookId),
    createReplaceChapterTextTool(params.pipeline, params.projectRoot, params.bookId),
    materialTool,
    materialRetrievalTool,
    createGrepTool(params.projectRoot),
    createLsTool(params.projectRoot),
    ...novelSkillTools,
    ...(loadSkillTool ? [loadSkillTool] : []),
  ];

  if (params.sessionKind === "edit") {
    return bookTools.filter((tool) => tool.name !== "generate_cover");
  }

  return bookTools;
}

export interface BookAgentTurnState {
  readonly anchors: ReturnType<typeof createTurnContextAnchors>;
  readonly budget: { completed: number };
  terminalToolResultTail: boolean;
  successfulProductionToolResultSeen: boolean;
}

export function createBookAgentTurnState(): BookAgentTurnState {
  return { anchors: createTurnContextAnchors(), budget: { completed: 0 }, terminalToolResultTail: false,
    successfulProductionToolResultSeen: false };
}

export interface BookAgentTurnProfile extends RuntimeDomainTurn {
  readonly systemPrompt: string;
  readonly tools: AgentTool[];
  readonly state: BookAgentTurnState;
  readonly streamFn: NonNullable<AgentOptions["streamFn"]>;
}

async function prepareBookTurnRegistry(config: AgentSessionConfig) {
  const { sessionId, language, pipeline, projectRoot } = config;
  // Normalize at the entry point so downstream comparisons, closures, and
  // fs paths never see `undefined`. The type is already `string | null`, but
  // some callers may bypass the type system (e.g. `activeBookId ?? null` gets
  // skipped) and we don't want that to (a) throw in path.join or (b) trigger
  // a spurious cache eviction because `null !== undefined`.
  const bookId: string | null = config.bookId ? assertSafeBookId(config.bookId) : null;
  const sessionKind: SessionKind = config.sessionKind ?? (bookId ? "book" : "chat");
  const requestId = config.requestId ?? randomUUID();
  const playMode = config.playMode;
  const actionSource = config.actionSource ?? "free-text";
  const requestedIntent = config.requestedIntent;
  const actionPayload = config.actionPayload;
  const configuredSkills = await loadConfiguredCapabilitySkills(config.selectedSkillAssetIds, config.selectedSkillVersions);
  const selectedAssetIds = new Set(config.selectedSkillAssetIds ?? []);
  const selectedMethods = configuredSkills.skills.filter(skill => skill.assetId && selectedAssetIds.has(skill.assetId))
    .map(skill => ({ ...skill, version: config.selectedSkillVersions?.[skill.assetId!] ?? skill.version }));
  const skillRegistry = createSkillRegistry({ ...configuredSkills, skills: [...configuredSkills.skills, ...selectedMethods, ...(config.selectedTemplateSkills ?? [])] });
  // 母本 Skill 是创作资产：写书对话里照常可用（查询、引用、二创、魔改），不因来源声明拦截。
  // 会话级稳定技能集（审计 P0-A）：auto 常驻本会话类型下全部可触发技能的元数据（正文按需
  // load_skill_body），不随这条消息说什么而变；forced/disabled 以本轮请求为准。
  const skillResolution = resolveSessionSkills(skillRegistry, {
    requestedSkills: [...[...selectedAssetIds].map(id => `asset:${id}`), ...(config.requestedSkills ?? []).filter(id => !selectedMethods.some(skill => skill.id === id))],
    disabledSkills: config.disabledSkills,
    sessionKind,
  });
  const novelSkillIds = skillResolution.usedSkills.filter(skill => skillResolution.forcedSkillIds.includes(skillReferenceId(skill))
    && skill.toolHints.includes("query_novel_index")).map(skill => skill.id);
  const model = resolveModel(config.model);
  const allowSystemFileRead = config.allowSystemFileRead ?? envFlagEnabled(process.env.SKOOB_AGENT_ALLOW_SYSTEM_READ, false);
  const suppressProductionTools = config.suppressProductionTools ?? false;
  const playWorldExists = sessionKind === "play"
    ? Boolean(await new PlayStore(projectRoot).loadWorld(sessionId))
    : false;

  const createOriginalTools = () => createAgentToolsForMode({
    pipeline,
    bookId,
    sessionId,
    sessionKind,
    actionSource,
    requestedIntent,
    actionPayload,
    projectRoot,
    allowSystemFileRead,
    language,
    playMode,
    playWorldExists,
    novelSkillIds,
    selectedNovelSources: config.selectedNovelSources,
    selectedResourceTemplateIds: config.selectedResourceTemplateIds,
    ...(config.novelSkillService ? { novelSkillService: config.novelSkillService } : {}),
    skillRegistry,
    selectedSkillIds: new Set(skillResolution.usedSkills.filter(s => skillResolution.forcedSkillIds.includes(skillReferenceId(s))).flatMap(s => [skillReferenceId(s), s.id])),
  });
  let originalTools: AgentTool[] | undefined;
  let extraTools = config.extraTools;
  if (config.prepareExtraTools) {
    originalTools = createOriginalTools();
    const originalRegistry = [...originalTools, ...(extraTools ?? [])];
    const visibleTools = suppressProductionTools
      ? originalRegistry.filter((tool) => !PRODUCTION_MUTATION_TOOL_NAMES.has(tool.name))
      : originalRegistry;
    const additionalTools = await config.prepareExtraTools(visibleTools, { requestId, sessionId, bookId, sessionKind });
    const names = new Set(originalRegistry.map((tool) => tool.name));
    for (const tool of additionalTools) {
      if (names.has(tool.name)) throw new Error(`Prepared tool already exists: ${tool.name}`);
      names.add(tool.name);
    }
    extraTools = [...(extraTools ?? []), ...additionalTools];
  }

  return { sessionId, language, projectRoot, bookId, sessionKind, requestId, playMode, actionSource,
    requestedIntent, actionPayload, skillResolution,
    model, allowSystemFileRead, suppressProductionTools, playWorldExists,
    originalTools, extraTools, createOriginalTools };
}

type BookTurnRegistry = Awaited<ReturnType<typeof prepareBookTurnRegistry>>;

function bookAgentTurnProfile(config: AgentSessionConfig, registry: BookTurnRegistry, options: {
  state?: BookAgentTurnState;
  onCompacted?: BookHistoryCompressionOptions["onCompacted"];
  initialCompaction?: BookHistoryCompressionOptions["initial"];
  commitCompaction?: BookHistoryCompressionOptions["commit"];
} = {}): BookAgentTurnProfile {
  const { sessionId, language, projectRoot, bookId, sessionKind, actionSource, requestedIntent,
    playWorldExists, skillResolution, model, originalTools, extraTools, suppressProductionTools } = registry;
  const state = options.state ?? createBookAgentTurnState();
  state.anchors.setTurnContext(config.capabilityContext);
  const baseSystemPrompt = buildAgentSystemPrompt(bookId, language, sessionKind, {
    actionSource, requestedIntent, playWorldExists, skills: skillResolution, bookIntentDraft: registry.actionPayload,
  });
  const systemPrompt = config.backgroundTaskContext ? `${baseSystemPrompt}\n\n${config.backgroundTaskContext}` : baseSystemPrompt;
  const allTools = [...(originalTools ?? registry.createOriginalTools()), ...(extraTools ?? [])];
  const tools = suppressProductionTools ? allTools.filter(tool => !PRODUCTION_MUTATION_TOOL_NAMES.has(tool.name)) : allTools;
  const getApiKey = (provider: string) => config.apiKey ?? getEnvApiKey(provider);
  const compressHistory = createBookHistoryCompressionTransform({
    initial: options.initialCompaction,
    commit: options.commitCompaction,
    model, systemPrompt, tools,
    reservedOutputTokens: Number.isFinite(model.maxTokens) ? model.maxTokens : 4096,
    stream: (summaryModel, context, streamOptions) => isLlmStubEnabled()
      ? stubAgentStream(summaryModel, context)
      : withLlmCallScope({ node: `agent.${sessionKind}.compaction`, ...(bookId ? { bookId } : {}),
        ...(config.ownerUserId ? { ownerUserId: config.ownerUserId } : {}),
      }, () => guardedStreamSimple(summaryModel, context, { ...streamOptions,
        ...(getApiKey(String(summaryModel.provider)) ? { apiKey: getApiKey(String(summaryModel.provider)) } : {}),
      })),
    onCompacted: options.onCompacted,
    onContextCompression: config.onContextCompression,
  });
  return {
    systemPrompt, tools, toolExecution: "parallel", state,
    transformContext: composeBookSessionContext(
      async (messages, signal, fixedInputTokens) => compressHistory(messages, signal, fixedInputTokens),
      [createBookContextPlanner(bookId, projectRoot, { onContextCompression: config.onContextCompression }), messages => state.anchors.plan(messages)],
    ),
    convertToLlm: messages => {
      state.terminalToolResultTail = hasUnansweredTerminalToolResult(messages);
      return convertAgentMessagesForModel(messages, model);
    },
    streamFn: (streamModel, context, streamOptions) => {
      if (state.terminalToolResultTail) {
        state.terminalToolResultTail = false;
        return localAssistantStopStream(streamModel);
      }
      if (isLlmStubEnabled()) return stubAgentStream(streamModel, context);
      return withLlmCallScope({ node: `agent.${sessionKind}`, ...(bookId ? { bookId } : {}),
        ...(config.ownerUserId ? { ownerUserId: config.ownerUserId } : {}),
      }, () => guardedStreamSimple(streamModel, context, streamOptions));
    },
    getApiKey,
    onEvent: event => {
      if (event.type !== "message_end") return;
      if (event.message.role === "toolResult" && isTerminalProductionToolName(event.message.toolName) && !event.message.isError) {
        state.successfulProductionToolResultSeen = true;
      }
      if (event.message.role === "assistant" && sessionKind === "book" && !state.successfulProductionToolResultSeen
        && looksLikeUnsavedChapterProse(extractTextFromAssistant(event.message))) {
        // Chat content is still useful draft material. Preserve it verbatim and
        // distinguish it from a chapter saved through the production tools.
        event.message.content.push({ type: "text", text: language === "zh"
          ? "\n\n以上为对话中的正文草稿，尚未保存到作品章节。"
          : "\n\nThe prose above is a chat draft and has not been saved as a book chapter." });
      }
    },
    complete: messages => {
      const assistant = lastAssistantMessage(messages);
      let errorMessage = assistantErrorMessage(assistant);
      return { responseText: continuedAssistantText(messages), messages: messages.slice(),
        ...(errorMessage ? { errorMessage } : {}) };
    },
  };
}

/** No agent, transcript, queue or model execution: original book policy for the durable host. */
export async function prepareBookAgentTurn(config: AgentSessionConfig, options: {
  state?: BookAgentTurnState;
  onCompacted?: BookHistoryCompressionOptions["onCompacted"];
  initialCompaction?: BookHistoryCompressionOptions["initial"];
  commitCompaction?: BookHistoryCompressionOptions["commit"];
} = {}): Promise<BookAgentTurnProfile> {
  return bookAgentTurnProfile(config, await prepareBookTurnRegistry(config), options);
}

/**
 * Run a book/play compatibility turn on the same native durable executor.
 * Domain profiles own business behavior; committed Pi tasks own execution.
 */
export async function runAgentSession(
  config: AgentSessionConfig,
  userMessage: string,
  initialMessages?: Array<{ role: string; content: string }>,
): Promise<AgentSessionResult> {
  if (config.sessionKind === "general") {
    if (!config.general) throw new Error("General agent runtime context is required");
    return runGeneralAgentSession({ ...config.general, model: resolveModel(config.model), sessionId: config.sessionId,
      apiKey: config.apiKey, streamFn: config.general.streamFn ?? ((model, context, options) =>
        isLlmStubEnabled() ? stubAgentStream(model, context) : withLlmCallScope({ node: "agent.general" }, () => guardedStreamSimple(model, context, options))),
    });
  }
  return runInAgentSessionQueue(config.projectRoot, config.sessionId, async () => {
    const canonical = await config.canonicalSession?.();
    if (canonical) return canonical;
    let prepared: PreparedRuntimeSession<AgentSessionResult> | undefined;
    let owned: Agent | undefined;
    try {
      return await runRuntimeSession(async () => {
        prepared = await prepareDurableBookSession(config, userMessage, initialMessages);
        const onReady = prepared.onReady;
        return { ...prepared, onReady: async agent => { owned = agent; await onReady?.(agent); } };
      });
    } catch (error) {
      if (!prepared) throw error;
      const messages = owned?.state.messages ?? [];
      const input = prepared.input as AgentMessage;
      let current: AgentMessage[] = [];
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index]!;
        if (message.role === "user" && "generalMessageId" in message && "generalMessageId" in input
          && message.generalMessageId === input.generalMessageId) { current = messages.slice(index + 1); break; }
      }
      return { responseText: continuedAssistantText(current), messages,
        errorMessage: error instanceof Error ? error.message : String(error) };
    }
  });
}

async function prepareDurableBookSession(
  config: AgentSessionConfig,
  userMessage: string,
  initialMessages?: Array<{ role: string; content: string }>,
): Promise<PreparedRuntimeSession<AgentSessionResult>> {
  const { onEvent } = config;
  const registry = await prepareBookTurnRegistry(config);
  const { sessionId, language, projectRoot, bookId, sessionKind, requestId, model } = registry;
  const controller = new AbortController();
  const scope = JSON.stringify(["book", config.ownerUserId ?? currentUserId() ?? projectRoot, sessionId]);
  const storage = await PostgresDurableStorage.open(requirePool(), scope);
  const existing = await storage.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
  // Only import the old transcript once. New turns read native history directly.
  const events = await readTranscriptEvents(projectRoot, sessionId);
  const runtime = existing ? await createSession(storage).snapshot(SkoobRuntimeDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT) : undefined;
  const importedThrough = Number(runtime?.references.legacyThroughSeq ?? -1);
  const legacy = events.filter(event => event.type !== "message" || !event.piDurable);
  const restored = existing
    ? restoreAgentMessagesFromTranscriptEvents(legacy.filter(event => event.seq > importedThrough), sessionKind)
    : await restoreAgentMessagesFromTranscript(projectRoot, sessionId, sessionKind);
  const initialAgentMessages = restored.length ? appendRestoredHistoryBoundary(adaptRestoredAgentMessagesForModel(restored, model), language)
    : !existing && initialMessages?.length ? plainToAgentMessages(initialMessages) : [];
  const turnState = { requestId, messageSeqs: new WeakMap<object, number>() };
  let conversation: Conversation | undefined;
  const bookContext = existing ? await createSession(storage).snapshot(BookContextDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT) : undefined;
  const profile = bookAgentTurnProfile(config, registry, {
    initialCompaction: bookContext?.compaction ?? undefined,
    commitCompaction: async record => {
      await conversation!.commit(async tx => { (await tx.doc(BookContextDoc, conversation!.id)).compaction = record; }, BACKGROUND_CONTEXT);
    },
    onCompacted: async ({ summary, lastSummarizedMessage }) => {
      const coveredThroughSeq = turnState.messageSeqs.get(lastSummarizedMessage);
      if (coveredThroughSeq === undefined) return;
      await appendAgentTranscriptEvent(projectRoot, sessionId, seq => ({ type: "context_compacted", version: 1,
        sessionId, requestId, seq, timestamp: Date.now(), coveredThroughSeq, summary }));
    },
  });
  const runtimeOptions: AgentOptions = {
    initialState: { model, systemPrompt: profile.systemPrompt, tools: profile.tools, messages: initialAgentMessages },
    finishTurn: ({ message }) => {
      if (message.stopReason === "error" || message.stopReason === "aborted") return;
      profile.state.budget.completed++;
      if (message.stopReason === "length") return { action: "continue" };
    },
    transformContext: profile.transformContext, convertToLlm: profile.convertToLlm,
    streamFn: profile.streamFn, getApiKey: profile.getApiKey,
  };
  const attachmentBlock = buildAttachmentUserBlock(config.attachments, language);
  const promptMessage = attachmentBlock ? `${userMessage}${attachmentBlock}` : userMessage;
  const promptImages = attachmentImages(config.attachments);

  // ----- Prepare transcript persistence -----
  await ensureSessionCreatedEvent(projectRoot, sessionId, bookId, sessionKind);
  await appendAgentTranscriptEvent(projectRoot, sessionId, (seq) => ({
    type: "request_started",
    version: 1,
    sessionId,
    requestId,
    seq,
    timestamp: Date.now(),
    sessionKind,
    input: promptMessage,
  }));

  let parentUuid: string | null = null;
  let piTurnIndex = 0;
  let lastAssistantUuid: string | null = null;

  const persistAgentEvent = async (event: AgentEvent): Promise<void> => {
    if (event.type === "turn_start") {
      piTurnIndex += 1;
      return;
    }
    if (event.type !== "message_end") return;

    const role = transcriptRoleForMessage(event.message);
    if (!role) return;


    const uuid = randomUUID();
    const isToolResult = role === "toolResult";
    const toolCallId = toolCallIdForMessage(event.message);
    const persisted = await appendAgentTranscriptEvent(projectRoot, sessionId, (seq) => ({
      type: "message",
      version: 1,
      sessionId,
      requestId,
      uuid,
      parentUuid: isToolResult && lastAssistantUuid ? lastAssistantUuid : parentUuid,
      seq,
      role, piDurable: true,
      timestamp: messageTimestamp(event.message),
      piTurnIndex,
      ...(toolCallId ? { toolCallId } : {}),
      ...(isToolResult && lastAssistantUuid
        ? { sourceToolAssistantUuid: lastAssistantUuid }
        : {}),
      message: role === "user" ? { ...event.message,
        ...(config.ownerUserId ? { senderId: config.ownerUserId } : {}),
        ...(config.userName ? { senderName: config.userName } : {}),
      } : event.message,
    }));

    if (event.message && typeof event.message === "object") turnState.messageSeqs.set(event.message, persisted.seq);
    if (role === "assistant") lastAssistantUuid = uuid;
    parentUuid = uuid;

    if (isToolResult && toolCallId && config.onToolResultPersisted) {
      const result = event.message as ToolResultMessage;
      try {
        await config.onToolResultPersisted({ requestId, toolCallId, toolName: result.toolName, result });
      } catch (error) {
        // The transcript is already committed: keep its result and original SSE event intact.
        console.error("[AgentSession] Tool-result acknowledgement failed", {
          sessionId, requestId, toolCallId, toolName: result.toolName,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  return {
    options: runtimeOptions,
    durable: { runId: requestId, signal: controller.signal, replayHistoryEvents: false, historyRevision: events.at(-1)?.seq ?? -1,
      openStorage: async () => storage, onConversation: ready => { conversation = ready; }, references: { sessionId, ...(bookId ? { bookId } : {}) } },
    input: { role: "user", content: [{ type: "text", text: promptMessage }, ...promptImages], timestamp: Date.now(),
      generalMessageId: requestId, ...(config.capabilityContext ? { bookCapabilityContext: config.capabilityContext } : {}) } as AgentMessage,
    signal: controller.signal,
    onReady: () => { activeSessions.set(sessionQueueKey(projectRoot, sessionId), { sessionId, controller }); },
    onEvent: async (event, signal) => {
      await profile.onEvent?.(event, signal);
      await persistAgentEvent(event);
      onEvent?.(event);
    },
    complete: async agent => {
      const finalAssistant = lastAssistantMessage(agent.state.messages);
      let errorMessage = assistantErrorMessage(finalAssistant);
      if (errorMessage) {
        const failedError = errorMessage;
        await appendAgentTranscriptEvent(projectRoot, sessionId, seq => ({ type: "request_failed", version: 1,
          sessionId, requestId, seq, timestamp: Date.now(), error: failedError }));
      } else {
        await appendAgentTranscriptEvent(projectRoot, sessionId, seq => ({ type: "request_committed", version: 1,
          sessionId, requestId, seq, timestamp: Date.now() }));
      }
      activeSessions.delete(sessionQueueKey(projectRoot, sessionId));
      return profile.complete!(agent.state.messages, profile.state.budget.completed);
    },
    fail: async error => {
      activeSessions.delete(sessionQueueKey(projectRoot, sessionId));
      await appendAgentTranscriptEvent(projectRoot, sessionId, seq => ({ type: "request_failed", version: 1,
        sessionId, requestId, seq, timestamp: Date.now(), error: error instanceof Error ? error.message : String(error) }));
    },
  };
}

// ---------------------------------------------------------------------------
// Cancellation of a live invocation; no cached Agent or execution state is retained.
// ---------------------------------------------------------------------------
export function abortAgentSession(projectRoot: string, sessionId: string): boolean {
  const entry = activeSessions.get(sessionQueueKey(projectRoot, sessionId));
  if (!entry) return false;
  entry.controller.abort("user_cancelled");
  return true;
}
