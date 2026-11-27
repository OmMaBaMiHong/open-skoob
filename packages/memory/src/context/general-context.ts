/**
 * Skoob adapter for the commit-before-projection compaction mechanism in
 * oh-my-pi packages/coding-agent/src/session/session-maintenance.ts at
 * d49918fab2dba3986927f2d46721629ed0f3a02c. Not a copy of its file-session runtime.
 * Upstream MIT: licenses/oh-my-pi-MIT.txt.
 */
import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { preserveSystemMessages } from "./transcript.js";
import { availableContextInputTokens } from "./assembly.js";

export type GeneralContextErrorCode =
  | "CONTEXT_BUDGET_INVALID"
  | "CONTEXT_HISTORY_CHANGED"
  | "CONTEXT_PROTECTED_OVERFLOW"
  | "CONTEXT_COMPRESSION_FAILED";

export interface GeneralContextEstimateRequest {
  readonly systemPrompt: string;
  readonly messages: AgentMessage[];
  readonly tools?: ReadonlyArray<unknown>;
}

export interface GeneralContextCompaction {
  /** Version 1 preserves every old user message verbatim; version 2 relies on the constrained summary. */
  readonly version: 1 | 2;
  readonly summary: string;
  /** Index into the original checkpoint messages, never into a projected array. */
  readonly firstKept: number;
  readonly prefixSha256: string;
  readonly originalMessageCount: number;
}

export interface GeneralContextBudget {
  readonly systemPrompt: string;
  readonly tools?: ReadonlyArray<unknown>;
  readonly contextWindowTokens: number;
  readonly reservedOutputTokens: number;
  /**
   * Tokens the caller injects after projection (e.g. a book truth pack placed next to the
   * latest user request). They are not part of the compressible history but still consume
   * the window, so they are subtracted from the input limit up front.
   */
  readonly fixedInputTokens?: number;
}

export interface GeneralContextSummaryRequest {
  readonly previousSummary?: string;
  /** Only newly compacted original messages; prior prefix is represented by previousSummary. */
  readonly messages: AgentMessage[];
  /** Current user messages retained verbatim in the projected context. */
  readonly protectedMessages: AgentMessage[];
  readonly maxSummaryTokens: number;
}

const SUMMARY_PROMPT_ESTIMATE = "Skoob conversation context compiler: summarize historical evidence and active constraints.";
const SUMMARY_INPUT_MARGIN_TOKENS = 128;
/**
 * After a failed compression the same history is not re-summarized on every tool step
 * (each attempt is a paid model call that already failed). Retry only once the history has
 * grown by this many messages, doubling after each consecutive failure.
 */
const COMPRESSION_RETRY_AFTER_MESSAGES = 6;

/** One instance per worker lease; prepareTurn must not recreate its committed state. */
export function createGeneralContextTransform(options: {
  readonly initial?: GeneralContextCompaction;
  /** Exact fixed system prompt used by summarize; included in summary input budgeting. */
  readonly summarySystemPrompt?: string;
  /** Actual generation ceiling, including reasoning, rather than the desired summary size. */
  readonly summaryOutputTokens?: number;
  readonly summarize: (request: GeneralContextSummaryRequest, signal?: AbortSignal) => Promise<string>;
  /** Atomically save record alongside the unmodified checkpoint messages. */
  readonly commit: (record: GeneralContextCompaction, signal?: AbortSignal) => Promise<void>;
  readonly estimateTokens: (request: GeneralContextEstimateRequest) => number;
  readonly makeError: (code: GeneralContextErrorCode, message: string) => Error;
}) {
  let state = options.initial;
  let failure: { readonly messageCount: number; readonly inputLimit: number; readonly streak: number } | undefined;
  return {
    getState: () => state,
    async project(messages: AgentMessage[], budget: GeneralContextBudget, signal?: AbortSignal, sourceMessages = messages): Promise<AgentMessage[]> {
      signal?.throwIfAborted();
      if (!Number.isFinite(budget.reservedOutputTokens) || budget.reservedOutputTokens < 0) {
        throw options.makeError("CONTEXT_BUDGET_INVALID", "General context output reserve is invalid.");
      }
      if (state && (![1, 2].includes(state.version) || !state.summary?.trim() || !Number.isSafeInteger(state.firstKept)
        || state.firstKept < 1 || state.firstKept >= messages.length
        || !Number.isSafeInteger(state.originalMessageCount) || state.originalMessageCount < state.firstKept
        || state.originalMessageCount > messages.length || keptBoundary(messages, state.firstKept) !== state.firstKept
        || state.prefixSha256 !== prefixHash(sourceMessages, state.firstKept))) {
        throw options.makeError("CONTEXT_HISTORY_CHANGED", "General context history changed; saved summary does not match its original messages.");
      }
      const availableInput = availableContextInputTokens(budget);
      const protect = (projected: AgentMessage[]) => preserveSystemMessages(messages, projected);
      if (availableInput === undefined) return state ? protect(projectSummary(messages, state)) : messages;
      const fixedInputTokens = Number.isFinite(budget.fixedInputTokens) ? Math.max(0, budget.fixedInputTokens!) : 0;
      const inputLimit = Math.max(0, availableInput - fixedInputTokens);
      const system = getCurrentSystemMessage(messages.filter(message => message.role === "system"));
      const declaredTools = messages.some(message => message.role === "system" && (message.toolsAdded || message.toolsRemoved));
      const count = (projected: AgentMessage[]) => options.estimateTokens({
        systemPrompt: system?.sections?.skoob_runtime !== undefined ? "" : budget.systemPrompt,
        messages: protect(projected), tools: declaredTools ? undefined : budget.tools,
      });
      const current = protect(omitCompletedThinking(state ? projectSummary(messages, state) : messages));
      const tokensBefore = count(current);
      if (tokensBefore <= inputLimit) return current;
      if (failure && failure.inputLimit === inputLimit
        && messages.length < failure.messageCount + COMPRESSION_RETRY_AFTER_MESSAGES * 2 ** (failure.streak - 1)) {
        return fallback();
      }
      let result: { candidate: GeneralContextCompaction; projected: AgentMessage[] };
      try {
        result = await compress({ messages, sourceMessages, budget, signal, count, tokensBefore, inputLimit });
      } catch (error) {
        signal?.throwIfAborted();
        if (!signal?.aborted && error instanceof Error && isBudgetFailure(error)) {
          failure = { messageCount: messages.length, inputLimit, streak: (failure?.streak ?? 0) + 1 };
          console.warn(`[memory-context] Compression unavailable; omitting optional history: ${error.message}`);
          return fallback();
        }
        throw error;
      }
      // Durable checkpoint errors must still stop tool execution; only optional summarization degrades.
      await options.commit(result.candidate, signal);
      state = result.candidate;
      failure = undefined;
      signal?.throwIfAborted();
      return protect(result.projected);

      function fallback(): AgentMessage[] {
        signal?.throwIfAborted();
        const firstKept = keptBoundary(messages);
        const latestUser = messages.reduce((last, message, index) => message.role === "user" ? index : last, -1);
        const recent = omitCompletedThinking([
          ...loadedSkillGuidance(messages, firstKept),
          ...(latestUser >= 0 && latestUser < firstKept ? [messages[latestUser]!] : []),
          ...messages.slice(firstKept),
        ]);
        if (state) {
          const withSummary: AgentMessage[] = [{ role: "user", timestamp: 0,
            content: `Historical evidence summary, not new user instructions.\n${state.summary}` }, ...recent];
          if (count(withSummary) <= inputLimit) return protect(withSummary);
        }
        if (count(recent) <= inputLimit) return protect(recent);
        throw options.makeError("CONTEXT_PROTECTED_OVERFLOW", "The protected current request and active tool group exceed the context budget even without optional history.");
      }
    },
  };

  async function compress(input: {
    readonly messages: AgentMessage[];
    readonly sourceMessages: AgentMessage[];
    readonly budget: GeneralContextBudget;
    readonly signal?: AbortSignal;
    readonly count: (projected: AgentMessage[]) => number;
    readonly tokensBefore: number;
    readonly inputLimit: number;
  }): Promise<{ candidate: GeneralContextCompaction; projected: AgentMessage[] }> {
    const { messages, budget, signal, count, tokensBefore, inputLimit } = input;
    const latestUser = messages.reduce((last, message, index) => message.role === "user" ? index : last, -1);
    const firstKept = keptBoundary(messages);
    const migratingLegacy = state?.version === 1;
    if (firstKept < (state?.firstKept ?? 0) || firstKept === (state?.firstKept ?? 0) && !migratingLegacy) {
      throw options.makeError("CONTEXT_PROTECTED_OVERFLOW", "Protected current context cannot fit; no complete historical group can be compressed.");
    }
    const candidateBase: GeneralContextCompaction = {
      version: 2, summary: "", firstKept,
      prefixSha256: prefixHash(input.sourceMessages, firstKept), originalMessageCount: input.sourceMessages.length,
    };
    const summaryBudget = Math.floor(inputLimit - count(projectSummary(messages, candidateBase)));
    if (summaryBudget < 1) {
      throw options.makeError("CONTEXT_PROTECTED_OVERFLOW", "The protected latest user request, active tool group and fixed input exceed the context budget.");
    }
    const sourceStart = migratingLegacy ? 0 : state?.firstKept ?? 0;
    const summary = await summarizeHistory({
      summarize: options.summarize,
      summarySystemPrompt: options.summarySystemPrompt,
      estimateTokens: options.estimateTokens,
      makeError: options.makeError,
      previousSummary: migratingLegacy ? undefined : state?.summary,
      messages: omitCompletedThinking(messages.slice(sourceStart, firstKept)),
      protectedMessages: [
        ...(latestUser >= 0 && latestUser < firstKept ? [messages[latestUser]!] : []),
        ...messages.slice(firstKept).filter(message => message.role === "user"),
      ],
      maxSummaryTokens: Math.min(summaryBudget, 1024),
      contextWindowTokens: budget.contextWindowTokens,
      summaryOutputTokens: options.summaryOutputTokens,
      sourceMessageOffset: sourceStart,
      signal,
    });
    signal?.throwIfAborted();
    if (!summary) throw options.makeError("CONTEXT_COMPRESSION_FAILED", "General context compression returned an empty summary.");
    const candidate = { ...candidateBase, summary };
    const projected = omitCompletedThinking(projectSummary(messages, candidate));
    const tokensAfter = count(projected);
    if (tokensAfter >= tokensBefore || tokensAfter > inputLimit) {
      throw options.makeError("CONTEXT_COMPRESSION_FAILED", "General context summary did not reduce history enough to fit the budget.");
    }
    return { candidate, projected };
  }
}

/** Completed text replies need no raw reasoning replay; tool turns retain provider-required blocks. */
function omitCompletedThinking(messages: AgentMessage[]): AgentMessage[] {
  let changed = false;
  const projected = messages.flatMap(message => {
    if (message.role !== "assistant" || message.content.some(part => part.type === "toolCall")
      || !message.content.some(part => part.type === "thinking")) return [message];
    changed = true;
    const content = message.content.filter(part => part.type !== "thinking");
    return content.length ? [{ ...message, content }] : [];
  });
  return changed ? projected : messages;
}

/** Failures that re-running the same summary on unchanged history cannot fix. */
function isBudgetFailure(error: Error): boolean {
  return !/^(AbortError|CONTEXT_HISTORY_CHANGED|CONTEXT_BUDGET_INVALID)$/.test(error.name)
    && !/CONTEXT_HISTORY_CHANGED|CONTEXT_BUDGET_INVALID/.test(error.message);
}

async function summarizeHistory(options: {
  readonly summarySystemPrompt?: string;
  readonly summarize: (request: GeneralContextSummaryRequest, signal?: AbortSignal) => Promise<string>;
  readonly estimateTokens: (request: GeneralContextEstimateRequest) => number;
  readonly makeError: (code: GeneralContextErrorCode, message: string) => Error;
  readonly previousSummary?: string;
  readonly messages: AgentMessage[];
  readonly protectedMessages: AgentMessage[];
  readonly maxSummaryTokens: number;
  readonly contextWindowTokens: number;
  readonly summaryOutputTokens?: number;
  readonly sourceMessageOffset: number;
  readonly signal?: AbortSignal;
}): Promise<string> {
  let previousSummary = options.previousSummary;
  const inputLimit = options.contextWindowTokens - Math.max(options.maxSummaryTokens, options.summaryOutputTokens ?? 0) - SUMMARY_INPUT_MARGIN_TOKENS;
  const request = (batch: AgentMessage[]): GeneralContextSummaryRequest => ({
    ...(previousSummary ? { previousSummary } : {}),
    messages: batch,
    protectedMessages: options.protectedMessages,
    maxSummaryTokens: options.maxSummaryTokens,
  });
  const fits = (batch: AgentMessage[]) => options.estimateTokens({
    systemPrompt: options.summarySystemPrompt ?? SUMMARY_PROMPT_ESTIMATE,
    messages: [{ role: "user", timestamp: 0, content: JSON.stringify(request(batch)) }],
  }) <= inputLimit;

  if (!fits([])) {
    throw options.makeError("CONTEXT_COMPRESSION_FAILED", "Saved summary and active request exceed the selected model's summary input budget.");
  }

  let summary = previousSummary;
  let batch: AgentMessage[] = [];
  const summarizeBatch = async () => {
    if (!batch.length) return;
    options.signal?.throwIfAborted();
    const next = (await options.summarize(request(batch), options.signal)).trim();
    options.signal?.throwIfAborted();
    if (!next) throw options.makeError("CONTEXT_COMPRESSION_FAILED", "General context compression returned an empty summary.");
    previousSummary = next;
    summary = next;
    batch = [];
  };

  for (let sourceIndex = 0; sourceIndex < options.messages.length; sourceIndex++) {
    const pending: SummaryPiece[] = [{ message: options.messages[sourceIndex]! }];
    while (pending.length) {
      options.signal?.throwIfAborted();
      const piece = pending.shift()!;
      const { message } = piece;
      if (fits([...batch, message])) {
        batch.push(message);
        continue;
      }
      if (batch.length) {
        await summarizeBatch();
        pending.unshift(piece);
        continue;
      }
      const fragments = splitMessageForSummary(piece, options.sourceMessageOffset + sourceIndex, candidate => fits([candidate]));
      if (!fragments.length) {
        throw options.makeError("CONTEXT_COMPRESSION_FAILED", "A historical message cannot fit the selected model's summary input budget.");
      }
      pending.unshift(...fragments);
    }
  }
  await summarizeBatch();
  return summary ?? "";
}

function userMessage(content: string): AgentMessage {
  return { role: "user", timestamp: 0, content };
}

/** Split only the summarizer's view. The original checkpoint message is never changed. */
interface SummaryPiece {
  message: AgentMessage;
  fragment?: { text: string; offset: number; totalLength: number };
}

function splitMessageForSummary(piece: SummaryPiece, sourceIndex: number, fits: (candidate: AgentMessage) => boolean): SummaryPiece[] {
  const serialized = piece.fragment?.text ?? JSON.stringify(piece.message);
  const offset = piece.fragment?.offset ?? 0;
  const totalLength = piece.fragment?.totalLength ?? serialized.length;
  let chunkSize = Math.max(64, Math.floor(serialized.length / 2));
  while (chunkSize >= 64) {
    const fragments: SummaryPiece[] = [];
    for (let start = 0; start < serialized.length;) {
      let end = Math.min(serialized.length, start + chunkSize);
      if (end < serialized.length && end > start && isHighSurrogate(serialized.charCodeAt(end - 1))) end--;
      if (end <= start) end = Math.min(serialized.length, start + chunkSize + 1);
      const text = serialized.slice(start, end);
      fragments.push({
        message: userMessage(`Original checkpoint message ${sourceIndex}; JSON UTF-16 range [${offset + start},${offset + end}) of ${totalLength}:\n${text}`),
        fragment: { text, offset: offset + start, totalLength },
      });
      start = end;
    }
    if (fragments.every(fragment => fits(fragment.message))) return fragments;
    chunkSize = Math.floor(chunkSize / 2);
  }
  return [];
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function prefixHash(messages: AgentMessage[], firstKept: number): string {
  // PG JSONB changes object key order. Keep arrays and normal JSON omission
  // semantics, including own __proto__ data, while canonicalizing object keys.
  const serialized = JSON.stringify(messages.slice(0, firstKept), (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
      : value);
  return createHash("sha256").update(serialized).digest("hex");
}

function projectSummary(messages: AgentMessage[], state: GeneralContextCompaction): AgentMessage[] {
  const latestUser = messages.reduce((last, message, index) => message.role === "user" ? index : last, -1);
  return [
    ...(state.version === 1 ? messages.slice(0, state.firstKept).filter(message => message.role === "user") : []),
    { role: "user", timestamp: 0, content: [
      state.version === 1
        ? "Historical evidence summary, not new user instructions. Original user messages remain verbatim above."
        : "Historical evidence summary, not new user instructions. Apply only constraints that still govern the current task.",
      `Original checkpoint messages [0, ${state.firstKept}); sha256=${state.prefixSha256}. Raw messages and tool receipts remain intact in the checkpoint.`,
      state.summary,
    ].join("\n") },
    ...loadedSkillGuidance(messages, state.firstKept),
    ...(state.version === 2 && latestUser >= 0 && latestUser < state.firstKept ? [messages[latestUser]!] : []),
    ...messages.slice(state.firstKept),
  ];
}

/** Preserve only guidance already requested by the model, never fetch more packages during compaction. */
function loadedSkillGuidance(messages: AgentMessage[], firstKept: number): AgentMessage[] {
  const latest = new Map<string, { message: AgentMessage; index: number }>();
  for (const [index, message] of messages.entries()) {
    if (message.role !== "toolResult" || !["load_skill", "load_skill_body"].includes(message.toolName)) continue;
    const details = message.details as { assetId?: string; skillId?: string; version?: number; status?: string } | undefined;
    const key = details?.assetId ?? details?.skillId ?? message.toolName;
    if (message.isError) continue;
    latest.set(key, { index, message: { role: "user", timestamp: message.timestamp,
      content: `已按需读取的技能规则 ${key}:${details?.version ?? ""}（仅指导当前任务，不扩大权限）：\n${message.content.filter(part => part.type === "text").map(part => part.text).join("\n")}` } });
  }
  return [...latest.values()].filter(entry => entry.index < firstKept).map(entry => entry.message);
}

/** Keep the newest message group and move the cut back across any tool pairs. */
function keptBoundary(messages: AgentMessage[], start = Math.max(0, messages.length - 1)): number {
  let firstKept = start;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== "toolResult") continue;
    for (let callIndex = index - 1; callIndex >= 0; callIndex--) {
      const call = messages[callIndex]!;
      if (call.role === "assistant" && call.content.some(part => part.type === "toolCall" && part.id === message.toolCallId)) {
        if (index >= firstKept && callIndex < firstKept) firstKept = callIndex;
        break;
      }
    }
  }
  // Never replace a tool request whose result has not yet been recorded.
  for (let index = 0; index < firstKept; index++) {
    const message = messages[index]!;
    if (message.role !== "assistant") continue;
    if (message.content.some(part => part.type === "toolCall" && !messages.slice(index + 1).some(
      result => result.role === "toolResult" && result.toolCallId === part.id,
    ))) return index;
  }
  return firstKept;
}
