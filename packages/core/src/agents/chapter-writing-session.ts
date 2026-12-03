import { Type, createAssistantMessageEventStream, type AssistantMessage, type TSchema, type Static } from "@earendil-works/pi-ai";
import { createVisibleThinkingReader } from "../llm/visible-thinking.js";
import type { AgentTool, AgentOptions } from "@earendil-works/pi-agent-core";
import { randomUUID } from "node:crypto";
import { runRuntimeSession } from "../agent/runtime/loop.js";
import { MemoryRuntimeStateStore, PostgresRuntimeStateStore, type RuntimeStateStore } from "../agent/runtime/state-store.js";
import { guardedStreamSimple } from "../agent/runtime/model-stream.js";
import { createExecutorContextTransform } from "../agent/runtime/executor-assembly.js";
import { requirePool } from "../db/pool.js";
import { resolvePiModel, clampTemperatureForModel } from "../llm/provider.js";
import { withLlmCallScope } from "../llm/call-log.js";
import { withMechanicalThinkingPolicy } from "../llm/thinking-policy.js";
import { getBookPersistence } from "../state/book-persistence.js";
import { chapterDigest } from "../creation-loop/chapter-checkpoints.js";
import { buildLengthSpec, countChapterLength, splitChapterAgentCards } from "../utils/length-metrics.js";
import { llmUsageFromPiUsage, workflowUsageFromLLMUsage } from "../llm/usage-cost.js";
import { mergeWorkflowUsage } from "../workflow/usage.js";
import type { WorkflowUsage } from "../workflow/contracts.js";
import type { GeneralContextCompaction } from "../agent/interaction/general-context.js";
import type { AgentContext } from "./base.js";
import { inspectChapterChangesSyntax } from "./chapter-changes.js";
import { recordExecutionSpan } from "../utils/execution-span.js";

const FORMAT_REPAIR_MAX_ATTEMPTS = 3;

type ChapterDraft = {
  content: string; revision: number; complete: boolean; lastMutation: string;
  /** An explicit per-chapter length selected from the author's current instructions. */
  targetLength?: number;
  outputContract?: "assistant-v1";
  actualLength?: number;
  received?: { callId: string; content: string; hasTools: boolean };
  formatRepair?: { original:string; validMetadata:string[]; metadata:string; errors:string[]; attempt?: number; corrections?: number };
  compaction: { [K in keyof GeneralContextCompaction]: GeneralContextCompaction[K] } | null;
};

// Some relays send this envelope as an ordinary SSE text delta followed by a normal stop.
const relayTimeoutEnvelope = /^[ \t]*\[req_[\w-]+\][ \t]+\[[^\]\r\n]+\][ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]*(?:\*\*)?Request exceeded \d+s limit(?:\*\*)?[ \t]*(?=\r?\n|$)/im;
const pendingRelayTimeout = /(?:^|\n)[ \t]*(?:\[(?:r(?:e(?:q(?:_[^\r\n]*)?)?)?)?|\[req_[\w-]+\][ \t]+\[[^\]\r\n]+\][ \t]*\r?\n(?:[ \t]*\r?\n)*[^\r\n]*)$/i;

// A model can split an opening metadata tag across text events. Publish only its prose prefix.
function streamedChapterProse(text: string): string {
  const prose = splitChapterAgentCards(text).prose.split(/<AGENTS_JSON>/i)[0]!;
  const open = prose.lastIndexOf("<");
  if (open < 0) return prose;
  const suffix = prose.slice(open).toUpperCase();
  return ["<AGENTS_JSON>", "<CHAPTER_CHANGES_JSON>"].some(tag => tag.startsWith(suffix)) ? prose.slice(0, open) : prose;
}

function assistantText(message: AssistantMessage): string {
  return message.content.filter(part => part.type === "text").map(part => part.text).join("");
}

function asChapterStreamResult(message: AssistantMessage): AssistantMessage {
  const text = assistantText(message);
  const match = relayTimeoutEnvelope.exec(text);
  if (!match) return message;
  let remainingProse = match.index;
  const content = message.content.flatMap<AssistantMessage["content"][number]>(part => {
    if (part.type !== "text") return [part];
    const prose = part.text.slice(0, remainingProse);
    remainingProse -= prose.length;
    return prose ? [{ ...part, text: prose }] : [];
  });
  return { ...message, content, stopReason: "error", errorMessage: text.slice(match.index).trim() };
}

export interface ChapterWritingSessionOptions {
  context: AgentContext;
  bookId: string;
  chapterNumber: number;
  language: "zh" | "en";
  targetLength: number;
  instructions: string;
  materials: string;
  maxTokens?: number;
  temperature: number;
  signal: AbortSignal;
  assertActive?: () => Promise<void>;
  /** Stable within workflow recovery, changes for an explicit new generation. */
  identity?: unknown;
  /** Recover paid native work opened before the book switched to an index-only prompt. */
  legacyIdentity?: () => Promise<unknown>;
  attempt?: number;
  priorRequestIds?: readonly string[];
  /** Current workflow generation and attempt from step.started. */
  workflowRequest?: { generation: string; id: string };
  initialDraft?: string;
  skipFormatRepair?: boolean;
  /** Explicitly retry pending CHAPTER_CHANGES_JSON extraction/repair on an already-saved chapter prose. */
  repairPendingMetadata?: boolean;
  check?: (kind: "continuity" | "style" | "expression", content: string) => Promise<unknown>;
  normalize?: (content: string, targetLength?: number) => Promise<{ content: string; applied: boolean }>;
  extraTools?: readonly AgentTool[];
  /** Use the book Skill index for material lookup when available. */
  indexedBookMaterials?: boolean;
  /** Same host loop; test adapters can supply an in-memory runtime state store and model. */
  openStateStore?: () => Promise<RuntimeStateStore> | RuntimeStateStore;
  stream?: AgentOptions["streamFn"];
}

/** Model owns writing decisions; native Pi owns tool execution and RuntimeStateStore owns single-row draft checkpoints. */
export async function runChapterWritingSession(options: ChapterWritingSessionOptions): Promise<{ content: string; usage: WorkflowUsage }> {
  const { context, signal } = options;
  if (!context.client._piModel) throw new Error("Chapter writing requires the configured Pi model.");
  const model = resolvePiModel(context.client, context.model);
  const identityKey = (value: unknown) => `book-skill:${chapterDigest(value)}`;
  const scope = (key: string | string[]) => JSON.stringify(["chapter-writing", options.bookId, options.chapterNumber, key]);
  let identity = identityKey(options.identity ?? randomUUID());
  const stateStore = await (options.openStateStore?.() ?? (options.identity
    ? new PostgresRuntimeStateStore(requirePool())
    : new MemoryRuntimeStateStore()));
  // All retries of one generation share its first request. A new revision or an
  // edit to the formal chapter starts a different checkpoint.
  const workflow = options.workflowRequest;
  let checkpointScope = workflow ? scope(["workflow", workflow.generation,
    options.priorRequestIds?.[0] ?? workflow.id, chapterDigest(options.initialDraft ?? null)]) : scope(identity);
  let savedDraft = await stateStore.read<ChapterDraft>(checkpointScope);
  if (!savedDraft && workflow) {
    savedDraft = await stateStore.read<ChapterDraft>(scope(identity));
    if (savedDraft) checkpointScope = scope(identity);
  }
  if (!savedDraft && options.identity && options.legacyIdentity) {
    const legacyKey = identityKey(await options.legacyIdentity());
    const legacyDraft = await stateStore.read<ChapterDraft>(scope(legacyKey));
    if (legacyDraft) {
      identity = legacyKey;
      checkpointScope = scope(legacyKey);
      savedDraft = legacyDraft;
    }
  }
  const existing = savedDraft !== null;
  const receivedDraft = await context.readGenerationDraft?.("chapter_write", identity, options.priorRequestIds);
  let state: ChapterDraft = savedDraft ?? { content: options.initialDraft ?? "", revision: options.initialDraft ? 1 : 0, complete: false, lastMutation: "", compaction: null };
  // Old saved/tool-produced text is already paid work.
  if (existing && !state.outputContract) {
    const recovered = state.content.trim() ? state.content : !receivedDraft?.structured ? receivedDraft?.text ?? "" : "";
    if (recovered.trim()) {
      try { return { content: recovered, usage: { tokens: 0, costUsd: 0 } }; }
      finally { await stateStore.close(); }
    }
  }
  const missingMetadataOnSavedProse = Boolean(
    options.repairPendingMetadata && state.complete && state.content.trim()
    && !state.formatRepair && !/<CHAPTER_CHANGES_JSON>/iu.test(state.content),
  );
  if (missingMetadataOnSavedProse) {
    state = {
      ...state,
      formatRepair: {
        original: state.content,
        validMetadata: [],
        metadata: "",
        errors: ["本章变化块缺失或原为占位符，需要依据已保存正文补齐。"],
      },
    };
  }
  const received = state.formatRepair ? "" : state.received && !state.received.hasTools ? state.received.content
    : receivedDraft?.text && receivedDraft.phase !== "complete" && !receivedDraft.structured ? receivedDraft.text : "";
  const repairReceived = state.received && !state.received.hasTools ? state.received.content : "";
  let paidRepairPrefix = state.formatRepair
    ? inspectChapterChangesSyntax(repairReceived).content.match(/<CHAPTER_CHANGES_JSON>[\s\S]*$/iu)?.[0] ?? ""
    : "";
  const joinRepairPrefix=(text:string)=>paidRepairPrefix&&!text.startsWith(paidRepairPrefix)&&!/<CHAPTER_CHANGES_JSON>/iu.test(text)?paidRepairPrefix+text:text;
  const repairInstruction = (repair: NonNullable<ChapterDraft["formatRepair"]>, prefix = "") => {
    const pending = inspectChapterChangesSyntax(repair.metadata).invalid.join("\n")
      || inspectChapterChangesSyntax(repair.original).invalid.join("\n");
    return [
      pending
        ? `仅修复本章变化块的JSON语法。保留以下数据的原字段和值，缺字段保持缺省，身份或引用不明保留待补。\n${pending}`
        : "根据已保存正文提取本章实际发生且可核对的变化。需要时通过 read_draft 回读正文。",
      "正文已经保存。只返回需要修复或补齐的变化数据，用名为 CHAPTER_CHANGES_JSON 的起止标签包住合法的 JSON 对象。不要输出占位符、示例、说明、正文或无依据的事实。",
      `上次校验错误为 ${repair.errors.join("，")}`,
      ...(prefix ? [`只继续已收到的metadata前缀之后尚未完成的部分，程序会拼接，不要重复前缀。\n${prefix}`] : []),
    ].join("\n");
  };
  const recoveryMaterial = state.formatRepair ? repairInstruction(state.formatRepair,paidRepairPrefix) : received
    ? `同一任务已收到并保存的未完成正文如下。保留此前缀，只继续未完成的部分，不重复前缀；程序会拼接保存。不要为补足篇幅追加请求。\n${received}` : "";
  let previewCall = "", previewText = "", previewHasTools = false;
  let previewWrites: Promise<void> = Promise.resolve();
  let stageTextWrites: Promise<void> = Promise.resolve();
  let stageTextError: unknown;
  let pendingReceived: ChapterDraft["received"] | undefined;
  let receivedDirty = false;
  let lastReceivedCommitAt = 0;
  let lastReceivedCommittedChars = 0;
  let completionError: unknown;
  let repairRequest:string|undefined;
  let repairStreamReceived:ChapterDraft['received'];
  const completedMessages=new Set<number>();
  let usage: WorkflowUsage = { tokens: 0, costUsd: 0 };
  const RECEIVED_COMMIT_INTERVAL_MS = 1500;
  const RECEIVED_COMMIT_CHARS = 800;
  const active = async () => { signal.throwIfAborted(); await options.assertActive?.(); signal.throwIfAborted(); };
  let commitLine: Promise<void> = Promise.resolve();
  const commit = async (change: (draft: typeof state) => void, receivedText = false) => {
    if (!receivedText) await active();
    const run = commitLine.then(async () => {
      const next = structuredClone(state);
      change(next);
      await stateStore.write(checkpointScope, next);
      state = next;
    });
    commitLine = run.catch(() => undefined);
    await run;
    if (!receivedText) await active();
  };
  const trackStageText = (result: unknown) => {
    if (!result || typeof (result as PromiseLike<unknown>).then !== "function") return;
    const settled = Promise.resolve(result).then(
      () => undefined,
      (error) => { if (stageTextError === undefined) stageTextError = error; },
    );
    stageTextWrites = stageTextWrites.then(() => settled);
  };
  const scheduleReceivedCommit = (next: ChapterDraft["received"], force = false) => {
    pendingReceived = next;
    receivedDirty = true;
    const now = Date.now();
    const charsDelta = next ? Math.abs(next.content.length - lastReceivedCommittedChars) : 0;
    if (!force && lastReceivedCommitAt > 0
      && now - lastReceivedCommitAt < RECEIVED_COMMIT_INTERVAL_MS
      && charsDelta < RECEIVED_COMMIT_CHARS) {
      return;
    }
    const snapshot = next;
    lastReceivedCommitAt = now;
    lastReceivedCommittedChars = snapshot?.content.length ?? 0;
    receivedDirty = false;
    previewWrites = previewWrites.then(async () => {
      await commit(draft => { draft.received = snapshot; }, true);
    });
    void previewWrites.catch(() => undefined);
  };
  const flushReceivedCommit = async () => {
    if (receivedDirty && pendingReceived) scheduleReceivedCommit(pendingReceived, true);
    await previewWrites;
  };
  const flushAllPreviewWrites = async () => {
    await flushReceivedCommit();
    await stageTextWrites;
    if (stageTextError !== undefined) {
      const error = stageTextError;
      stageTextError = undefined;
      throw error;
    }
  };
  const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value });
  const tool = <T extends TSchema>(name: string, description: string, parameters: T,
    execute: (args: Static<T>, callId: string) => Promise<unknown>): AgentTool<T> => ({
      name, label: name, description, parameters, replay: "safe",
      async execute(id, args) {
        await active();
        context.onExecutionProgress?.({ stage: name, status: "running", message: description });
        try {
          const value = await execute(args, id);
          await active();
          context.onExecutionProgress?.({ stage: name, status: "done", message: description });
          return result(value);
        } catch (error) {
          signal.throwIfAborted();
          context.onExecutionProgress?.({ stage: name, status: "error", message: error instanceof Error ? error.message : String(error) });
          throw error;
        }
      },
    });
  const tools: AgentTool[] = [
    tool("read_draft", "按需回读已有正文或暂停时已收到的正文，支持按字符分页。", Type.Object({ offset: Type.Optional(Type.Integer({ minimum: 0 })), length: Type.Optional(Type.Integer({ minimum: 1 })) }), async args => {
      const content = received || state.content;
      const offset = args.offset ?? 0, size = args.length ?? 12000;
      return { content: content.slice(offset, offset + size), nextOffset: offset + size < content.length ? offset + size : null };
    }),
    tool("read_book_file", "按本书 Skill 或作者给出的路径读取一项资料，支持分页。", Type.Object({ path: Type.String(), offset: Type.Optional(Type.Integer({ minimum: 0 })), length: Type.Optional(Type.Integer({ minimum: 1 })) }), async args => {
      const content = await getBookPersistence().readFile(options.bookId, args.path);
      if (content === null) throw new Error("资料不存在。请使用本书 Skill 中对应的资料引用，或依据已确认章纲继续。");
      const offset = args.offset ?? 0, size = args.length ?? 12000;
      return { path: args.path, content: content.slice(offset, offset + size), nextOffset: offset + size < content.length ? offset + size : null };
    }),
    tool("search_web", "需要外部事实时检索联网资料。服务失败可调整查询或用已有资料继续；不要编造来源。", Type.Object({ query: Type.String(), count: Type.Optional(Type.Integer({ minimum: 1 })) }), async args => {
      if (!context.webResearch) throw new Error("当前宿主未配置联网检索。可继续用书内资料，说明未核实的外部事实。");
      return context.webResearch.search(args.query, args.count ?? 5, signal);
    }),
    tool("read_web_page", "按需读取检索来源页面。", Type.Object({ url: Type.String(), length: Type.Optional(Type.Integer({ minimum: 1 })) }), async args => {
      if (!context.webResearch) throw new Error("当前宿主未配置网页读取，可使用已有资料。");
      return context.webResearch.read(args.url, args.length ?? 12000, signal);
    }),
    ...(options.extraTools ?? []),
  ];
  const availableTools = () => received || state.content ? tools : tools.filter(tool => tool.name !== "read_draft");
  const indexedToolNames = new Set(["read_book_file", "compose_context", "retrieve_source_reference"]);
  const length = buildLengthSpec(options.targetLength, options.language);
  const lengthGuidance = options.language === "en"
    ? `Aim for about ${length.target} words of prose (suggested range ${length.softMin}–${length.softMax}). This is the pacing target even when a general writing guide suggests a minimum. Keep the chapter’s essential events, recap and closing hook. The author's explicit length for this chapter takes priority.`
    : `正文目标为 ${length.target} 字左右（建议 ${length.softMin}–${length.softMax} 字）。按这个目标分配各场篇幅，保留章纲核心事件、主角复盘与章尾钩子，收紧重复铺陈。通用写法中的篇幅表述以本章目标为准，作者本次明确的字数要求优先。`;
  const systemPrompt = [options.instructions,
    "本章确认章纲和作者要求已随消息提供，信息齐全时直接从章节标题和第一段正文开写。仅在某个具体事实缺失且影响落笔时，按本书 Skill 中对应的引用取用该项资料。",
    lengthGuidance,
    "直接以普通 assistant 文本输出正文及要求的本章变化块。保存、实际字数统计和交付由程序处理，不需要存稿或完成工具。正常文本输出结束即保存，不因实际篇幅不足自动续写、审校或重写。资料工具的说明与回执不属于正文。",
    "保留作者要求、已确认事实与已有有效正文。表达要求按作者本次明确要求、所选表达风格、当前正文 Skill 的顺序处理。用户暂停或取消时立即停止。",
  ].join("\n\n");
  let writerActivity = "";
  const reportWriter = (message: string) => {
    if (writerActivity === message) return;
    writerActivity = message;
    context.onExecutionProgress?.({ stage: "writer", status: "running", message });
  };
  const sessionStarted = performance.now();
  let firstProseSaved = false;
  const stream: NonNullable<AgentOptions["streamFn"]> = (m, c, o) => {
    const repairTurn = Boolean(state.formatRepair);
    const run = () => withLlmCallScope({ node: repairTurn ? "chapter.format-repair" : "agent.chapter", stage: repairTurn ? "chapter.format-repair" : "chapter.agent" }, () => {
    reportWriter(repairTurn ? "正文已保存，正在整理本章变化" : "已请求写作模型，等待响应");
    const modelContext = options.indexedBookMaterials
      ? { ...c, messages: c.messages.map(message => message.role === "system" && message.toolsAdded
        ? { ...message, toolsAdded: message.toolsAdded.filter(tool => !indexedToolNames.has(tool.name)) }
        : message) }
      : c;
    const response = (options.stream ?? guardedStreamSimple)(m, modelContext, { ...o, apiKey: context.client._apiKey, ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }), temperature: clampTemperatureForModel(context.client.service, context.model, options.temperature) });
    void Promise.resolve(response).then(s => s.result()).then(message => {
      usage = mergeWorkflowUsage(usage, workflowUsageFromLLMUsage(llmUsageFromPiUsage({ service: context.client.service, model: context.model, baseUrl: model.baseUrl }, message.usage)));
    }).catch(() => {});
    // Keep relay notices out of both live/committed Pi prose. Repair text is
    // captured before forwarding so abort cannot lose a paid metadata prefix.
    const forwarded=createAssistantMessageEventStream(),callId=randomUUID();
    const readThinking = createVisibleThinkingReader();
    const captureRepairText = async (message: AssistantMessage, force = false) => {
      if (!repairTurn || message.content.some(part => part.type === "toolCall")) return;
      const text = assistantText(message);
      if (!text) return;
      const candidate = joinRepairPrefix(text);
      if (candidate === repairStreamReceived?.content && !force) return;
      const received = { callId, content: candidate, hasTools: false };
      repairStreamReceived = received;
      scheduleReceivedCommit(received, force);
      if (force) await flushReceivedCommit();
    };
    void (async()=>{
      let last:AssistantMessage|undefined;
      try {
        const upstream=await response;
        for await(const event of upstream) {
          if (event.type === "done" || event.type === "error") continue;
          if (!repairTurn && (event.type === "thinking_start" || event.type === "thinking_delta")) reportWriter("写作模型正在思考");
          const thought = readThinking.read(event);
          if (!repairTurn && thought) context.onThinkingText?.(thought.text, `${callId}:${thought.index}`);
          const text = assistantText(event.partial);
          if (relayTimeoutEnvelope.test(text) || pendingRelayTimeout.test(text)) continue;
          // The SDK can mutate the same partial on subsequent deltas.
          const partial = { ...event.partial, content: event.partial.content.map(part => part.type === "text" ? { ...part } : part) };
          last = partial;
          if (repairTurn) await captureRepairText(partial, false);
          forwarded.push({ ...event, partial });
        }
        const message = asChapterStreamResult(await upstream.result());
        if (!repairTurn) {
          for (const thought of readThinking.complete(message)) context.onThinkingText?.(thought.text, `${callId}:${thought.index}`);
        }
        if (repairTurn) await captureRepairText(message, true);
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          forwarded.push({ type: "error", reason: message.stopReason, error: message });
        } else if (message.stopReason !== "pending") {
          forwarded.push({ type: "done", reason: message.stopReason, message });
        }
        forwarded.end(message);
      } catch(error) {
        completionError=error;
        const failed:AssistantMessage={...(last??{role:'assistant',content:[],api:m.api,model:m.id,provider:m.provider,timestamp:Date.now(),usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}),stopReason:'error',errorMessage:error instanceof Error?error.message:String(error)};
        forwarded.push({type:'error',reason:'error',error:failed});forwarded.end(failed);
      }
    })();
    return forwarded;
    });
    return repairTurn ? withMechanicalThinkingPolicy("chapter.format-repair", run) : run();
  };
  const tokenEstimateTools = options.indexedBookMaterials
    ? tools.filter(tool => !indexedToolNames.has(tool.name))
    : tools;
  const compress = createExecutorContextTransform({ model, systemPrompt, tools: tokenEstimateTools, reservedOutputTokens: options.maxTokens ?? 0,
    initialCompaction: state.compaction ?? undefined, summarySystemPrompt: "保留作者目标、确认事实、已收到正文、资料与工具回执、未解决问题。不要重写正文；需要时通过 read_draft 回读。",
    streamModel: model, stream: stream as never, commit: record => commit(draft => { draft.compaction = record; }),
  });
  try {
    await active();
    const explicitMetadataRetry = Boolean(options.repairPendingMetadata && state.formatRepair && state.formatRepair.attempt !== options.attempt);
    if (state.complete && state.content.trim() && !explicitMetadataRetry) return { content: state.content, usage };
    if (state.formatRepair) {
      const saved = inspectChapterChangesSyntax(state.content);
      // Replay deterministic repairs and exhausted metadata work without reopening a paid generation.
      if (saved.content !== state.content && saved.valid.length && !saved.errors.length) return { content: saved.content, usage };
      if (!explicitMetadataRetry && (options.skipFormatRepair || (state.formatRepair.corrections ?? 0) >= FORMAT_REPAIR_MAX_ATTEMPTS)) {
        if (splitChapterAgentCards(saved.content).prose.trim()) return { content: saved.content, usage };
        if (state.formatRepair.attempt === options.attempt) {
          throw new Error(`本章附带 JSON 格式修正次数已用完，正文未完成。原始错误：${state.formatRepair.errors.join('；')}`);
        }
      }
    }
    await commit(draft => {
      draft.outputContract = "assistant-v1";
      if (!existing && state.content) { draft.content = options.initialDraft!; draft.revision = 1; }
    });
    return await runRuntimeSession(() => ({
      signal,
      input: [options.materials, recoveryMaterial].filter(Boolean).join("\n\n"),
      onEvent: event => {
        if (event.type === "message_start" && event.message.role === "assistant") {
          previewCall = randomUUID(); previewText = ""; previewHasTools = false;
          return;
        }
        if (event.type !== "message_update" && event.type !== "message_end" || event.message.role !== "assistant") return;
        if(completedMessages.has(event.message.timestamp)) return;
        if(event.type==="message_end"&&event.message.stopReason!=="error"&&event.message.stopReason!=="aborted") return;
        const text = assistantText(event.message);
        const hasTools = event.message.content.some(part => part.type === "toolCall");
        if (!text || text === previewText && hasTools === previewHasTools) return;
        const callId = previewCall ||= randomUUID();
        const start = !previewText || !text.startsWith(previewText);
        const prose = streamedChapterProse((received && !hasTools ? received : "") + text);
        const previous = streamedChapterProse((received && !hasTools ? received : "") + previewText);
        const delta = start ? prose : prose.startsWith(previous) ? prose.slice(previous.length) : "";
        previewText = text; previewHasTools = hasTools;
        // The native message may acquire a tool call after its text has started.
        // Coalesce durable draft.received commits and avoid blocking every SSE delta
        // on PG/S3 round-trips so createGenerationPreview's coalescing queue can batch.
        const receivedPayload = state.formatRepair && repairStreamReceived
          ? repairStreamReceived
          : { callId, content: state.formatRepair && !hasTools ? joinRepairPrefix(text) : text, hasTools };
        const forceCommit = event.type === "message_end" || hasTools;
        scheduleReceivedCommit(receivedPayload, forceCommit);
        if (!hasTools && !state.formatRepair) {
          if (start) {
            trackStageText(context.onStageText?.({ phase: "start", stage: "chapter_write", label: "正文输出候选", callId, structured: false, dependencyKey: identity }));
          }
          if (delta) {
            trackStageText(context.onStageText?.({ phase: "delta", stage: "chapter_write", text: delta, callId, structured: false, dependencyKey: identity }));
            if (!firstProseSaved) {
              firstProseSaved = true;
              recordExecutionSpan("chapter.first-prose", sessionStarted, { bookId: options.bookId, chapterNumber: options.chapterNumber, attempt: options.attempt });
            }
            reportWriter("正文正在输出");
          }
        }
        if (event.type === "message_end") return flushAllPreviewWrites();
      },
      options: {
        initialState: { model, systemPrompt, tools: availableTools(), thinkingLevel: "off" }, toolExecution: "parallel", streamFn: stream,
        transformContext: async (messages, s) => {
          await active();
          return compress(messages, s);
        },
        beforeToolCall: async ({ toolCall }) => {
          await active();
          const label = tools.find(tool => tool.name === toolCall.name)?.label;
          reportWriter(label && label !== toolCall.name ? `写作模型正在使用${label}` : "写作模型正在查阅资料");
          return undefined;
        },
        prepareNextTurnWithContext: ({ context: turnContext }) => {
          if(!repairRequest) return;
          const content=repairRequest;repairRequest=undefined;
          return { context: { ...turnContext, tools: availableTools() }, messages:[{role:"system",content,timestamp:Date.now()}]};
        },
        finishTurn: async ({ message }) => {
          if (message.stopReason === "error" || message.stopReason === "aborted" || message.content.some(part => part.type === "toolCall")) return;
          const text = message.content.filter(part => part.type === "text").map(part => part.text).join("");
          const repairing = state.formatRepair;
          const noRepairText = Boolean(repairing && !text.trim());
          if (!repairing && !text.trim()) return;
          const repair = repairing ? inspectChapterChangesSyntax(joinRepairPrefix(text)) : undefined;
          const repairedBlocks = repair ? [...repair.valid, ...repair.invalid] : [];
          let candidate = received && !text.startsWith(received) ? received + text : text;
          if (repairing) {
            const { prose, agentCards } = splitChapterAgentCards(repairing.original);
            // Keep the pending changes until the model returns a substantive block.
            const pending = repairedBlocks.length ? repairedBlocks : [repairing.metadata];
            const blocks = new Set([...repairing.validMetadata, ...pending]);
            candidate = [prose, ...agentCards, ...blocks].join("");
          }
          const syntax = inspectChapterChangesSyntax(candidate);
          const { content } = syntax;
          if (repairing && !repairedBlocks.length) syntax.errors.push("修复响应未返回变化块；原metadata仍待修复。");
          const { prose } = splitChapterAgentCards(content);
          const corrections = repairing ? (repairing.attempt === options.attempt ? repairing.corrections ?? 0 : 0) + 1 : 0;
          const exhausted = corrections >= FORMAT_REPAIR_MAX_ATTEMPTS;
          const hasProse = Boolean(prose.trim());
          // A repair can spend its output budget entirely on thinking. Keep
          // its original changes block for sync and release the saved prose.
          const metadataPending = syntax.errors.length > 0 && hasProse
            && (noRepairText || (options.skipFormatRepair && !options.repairPendingMetadata) || exhausted);
          try {
            await flushAllPreviewWrites();
            await commit(draft => {
              draft.content = content;
              draft.actualLength = countChapterLength(prose, options.language === "en" ? "en_words" : "zh_chars");
              draft.revision++;
              draft.complete = hasProse && (syntax.errors.length === 0 || metadataPending);
              draft.lastMutation = `assistant:${message.timestamp}`;
              delete draft.received;
              pendingReceived = undefined;
              receivedDirty = false;
              if (syntax.errors.length) {
                draft.formatRepair = {
                  original: repairing?.original ?? content,
                  validMetadata: syntax.valid,
                  metadata: syntax.invalid.join("\n"),
                  errors: syntax.errors,
                  attempt: options.attempt,
                  corrections,
                };
              } else delete draft.formatRepair;
            });
            completedMessages.add(message.timestamp);
            const label = metadataPending ? "正文已保存，部分章节变化待补" : syntax.errors.length ? "正文已保存，正在修复附带JSON格式" : "正文已保存";
            await context.onStageText?.({ phase: "complete", stage: "chapter_write", label, text: prose, structured: false, callId: previewCall || randomUUID(), dependencyKey: identity });
            paidRepairPrefix="";
            if (state.formatRepair && !state.complete) {
              if (exhausted) {
                completionError = new Error(`本章附带 JSON 格式修正 ${FORMAT_REPAIR_MAX_ATTEMPTS} 次后仍失败，正文未完成。原始错误：${state.formatRepair.errors.join('；')}`);
                return;
              }
              repairRequest=repairInstruction(state.formatRepair);return {action:"continue" as const};
            }
          } catch(error) {
            // Native hook reports are not a business receipt. Surface the exact
            // storage error from complete(), without asking the model to repeat.
            completionError=error;
          }
        },
      },
      complete: agent => {
        signal.throwIfAborted();
        if(completionError) throw completionError;
        if (!state.complete) throw new Error([...agent.state.messages].reverse().find(m => m.role === "assistant")?.errorMessage ?? "模型未返回正文，已收到的文本仍保留，可由作者继续。");
        return { content: state.content, usage };
      },
    }));
  } finally {
    // Cancellation may release the native event waiter before its received-text write settles.
    try { await flushAllPreviewWrites(); } finally { await stateStore.close(); }
  }
}
