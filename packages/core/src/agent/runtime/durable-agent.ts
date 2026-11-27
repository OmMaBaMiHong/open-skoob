import { Agent, type AgentOptions, type AgentEvent, type AgentMessage, type AgentTurnContext } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, createModels, createProvider,
  type AssistantMessage, type Message, type ToolResultMessage, type ImageContent } from "@earendil-works/pi-ai";
import type { JsonValue } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { Harness, GenerationTask, LiveDoc, createRegistry, defineDoc, defineExtension, hook, section, watchEvents,
  type Storage, type Conversation, type EntryRecord, type Extension, type ToolRegistration,
  type AgentEvent as DurableEvent, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { preserveSystemMessages } from "@skoob/memory/context";
import { canonicalJson } from "../../utils/canonical-json.js";
import { toolRecoveryFailure, withToolRecovery } from "./tool-recovery.js";

const CONTINUE_INPUT = "Continue exactly where the previous response stopped. Preserve completed text and tool results; do not repeat them. Reissue a truncated tool call with complete arguments.";
// Native request checkpoints pin a model reference. The host route is stable,
// while resolve() reauthorizes the user's selected provider/model on every run.
const HOST_MODEL = { provider: "skoob-host", modelId: "selected" };

export interface DurableRuntimeOptions {
  openStorage: () => Promise<Storage>;
  /** A host run, distinct from its stable conversation ID and from explicit resends. */
  runId: string;
  /** Existing compatibility projections already contain committed historical entries. */
  replayHistoryEvents?: boolean;
  /** Atomically marks the legacy projection prefix imported into native history. */
  historyRevision?: number;
  /** Host persisted retry of a settled transient model failure. */
  resumeAttempt?: number;
  signal?: AbortSignal;
  /** Additional native tools, tasks, hooks and prompt sections supplied by a business. */
  extensions?: readonly Extension[];
  /** Business adapters may bind native document commits without owning a second loop. */
  onConversation?: (conversation: Conversation) => void | Promise<void>;
  references?: Record<string, JsonValue>;
  /** Persistence failure leaves the host lease for recovery rather than failing paid work. */
  onStorageFailure?: (error: unknown) => void;
}

/** Runtime references only. Chapters, assets and financial facts remain in their business repositories. */
export const SkoobRuntimeDoc = defineDoc<{
  references: Record<string, JsonValue>; runId: string; pendingEvidence: number | null;
  toolRecovery?: { scope: string; afterEntry: number };
}>({ kind: "skoob.runtime", version: 1, scope: "conversation", history: "latest", fork: "current",
  initial: () => ({ references: {}, runId: "", pendingEvidence: null }) });

const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;
const messageKey = (message: AgentMessage) => canonicalJson(message);
function entryMessages(entry: EntryRecord): AgentMessage[] {
  if (entry.kind === "skoob.history" || entry.kind === "skoob.input") {
    const data = entry.data as { message?: AgentMessage } | undefined;
    if (data?.message) return [structuredClone(data.message)];
  }
  if (entry.kind === "pi.user" && entry.model?.[0]?.role === "user" && entry.model[0].content === CONTINUE_INPUT) {
    return [{ role: "system", content: "", sections: { skoob_continuation: CONTINUE_INPUT }, timestamp: entry.model[0].timestamp }];
  }
  return structuredClone(entry.model ?? []) as AgentMessage[];
}

/**
 * Compatibility surface for current business profiles. No agent-core loop runs:
 * Harness owns generation, tool tasks, inbox, checkpoints and native documents.
 */
export class DurableRuntimeAgent extends Agent {
  private readonly registry = createRegistry();
  private readonly observers = new Set<(event: AgentEvent, signal: AbortSignal) => void | Promise<void>>();
  private readonly pending: Array<{ message: AgentMessage; mode: "steer" | "followUp" }> = [];
  private harness?: Harness;
  private conversation?: Conversation;
  private active?: Promise<void>;
  private controller = new AbortController();
  private eventLine: Promise<void> = Promise.resolve();
  private projectionError?: unknown;
  private closing?: Promise<void>;
  private ready!: () => void;
  private readonly whenReady = new Promise<void>(resolve => { this.ready = resolve; });
  private readonly seenEntries = new Set<number>();
  private readonly entryRecords = new Map<number, EntryRecord>();
  private readonly omittedEntries = new Set<number>();
  private readonly projectedKeys: Set<string>;
  private currentPrompt: string;
  private lastAssistant?: AssistantMessage;
  private roundResults: ToolResultMessage[] = [];
  private readonly endedTurns = new Set<string>();
  private lastTurn?: AgentTurnContext;
  private partial?: AssistantMessage;
  private continuation = "";
  private recoveryAfterEntry = 0;
  private get recoveryScope(): string { return `${this.durable.runId}:${this.durable.resumeAttempt ?? 0}`; }
  private recoveryMessages(): AgentMessage[] {
    return [...this.entryRecords.values()].filter(entry => entry.id > this.recoveryAfterEntry && !this.omittedEntries.has(entry.id))
      .sort((a, b) => a.id - b.id).flatMap(entryMessages);
  }

  constructor(private readonly configuration: AgentOptions, private readonly durable: DurableRuntimeOptions) {
    super({ ...configuration, initialState: { ...configuration.initialState, systemPrompt: undefined, tools: [] } });
    this.state.tools = configuration.initialState?.tools ?? [];
    this.projectedKeys = new Set(this.state.messages.map(messageKey));
    this.currentPrompt = configuration.initialState?.systemPrompt ?? "";
    this.installBusiness();
    for (const extension of durable.extensions ?? []) this.registry.install(extension);
  }

  override subscribe(listener: (event: AgentEvent, signal: AbortSignal) => void | Promise<void>): () => void {
    this.observers.add(listener); return () => { this.observers.delete(listener); };
  }
  private async publish(event: AgentEvent): Promise<void> {
    for (const observer of this.observers) await observer(event, this.controller.signal);
  }
  override steer(message: AgentMessage): void { this.queue(message, "steer"); }
  override followUp(message: AgentMessage): void { this.queue(message, "followUp"); }
  private queue(message: AgentMessage, mode: "steer" | "followUp"): void {
    this.pending.push({ message, mode });
    // Admission remains serialized with event projection; errors fail this invocation.
    if (this.conversation) this.eventLine = this.eventLine.then(() => this.drain()).catch(error => this.projectionFailed(error));
  }
  override hasQueuedMessages(): boolean { return this.pending.length > 0; }
  override peekQueuedMessages(): AgentMessage[] { return this.pending.map(item => item.message); }
  override clearAllQueues(): void { this.pending.length = 0; }
  override clearSteeringQueue(): void { this.removeQueue("steer"); }
  override clearFollowUpQueue(): void { this.removeQueue("followUp"); }
  private removeQueue(mode: "steer" | "followUp"): void {
    for (let i = this.pending.length - 1; i >= 0; i--) if (this.pending[i]!.mode === mode) this.pending.splice(i, 1);
  }
  override get signal(): AbortSignal | undefined { return this.controller.signal; }
  override abort(): void {
    const reason = this.durable.signal?.reason;
    this.controller.abort(reason);
    // Closing a host preserves native checkpoints. Only explicit user cancellation
    // aborts the durable conversation; cancelling a waiter alone never cancels Pi work.
    const preserve = ["worker_shutdown", "durability_lost", "external_result_uncertain", "subtask_lease_lost"].includes(String(reason))
      || reason instanceof Error && "code" in reason && reason.code === "LEASE_LOST";
    this.closing = (async () => {
      await this.whenReady;
      if (!preserve) await this.conversation?.abort(BACKGROUND_CONTEXT);
      await this.harness?.close(BACKGROUND_CONTEXT);
    })();
    void this.closing.catch(() => undefined);
  }
  override waitForIdle(): Promise<void> { return this.active ?? Promise.resolve(); }
  override prompt(message: AgentMessage | AgentMessage[]): Promise<void>;
  override prompt(input: string, images?: ImageContent[]): Promise<void>;
  override prompt(input: string | AgentMessage | AgentMessage[], images?: ImageContent[]): Promise<void> {
    const messages = typeof input === "string"
      ? [{ role: "user" as const, content: [{ type: "text" as const, text: input }, ...(images ?? [])], timestamp: Date.now() }]
      : Array.isArray(input) ? input : [input];
    return this.start(messages);
  }
  override continue(): Promise<void> { return this.start([]); }
  private start(messages: AgentMessage[]): Promise<void> {
    if (this.active) throw new Error("Agent is already running");
    this.active = this.run(messages).finally(() => { this.active = undefined; });
    return this.active;
  }

  private agentContext() { return { messages: this.state.messages, tools: this.state.tools }; }
  private turnContext(message: AssistantMessage): AgentTurnContext {
    return { message, toolResults: this.roundResults, context: this.agentContext(), newMessages: this.state.messages };
  }
  private async refresh(): Promise<void> {
    if (!this.lastTurn) return;
    const update = this.configuration.prepareNextTurnWithContext
      ? await this.configuration.prepareNextTurnWithContext(this.lastTurn, this.controller.signal)
      : await this.configuration.prepareNextTurn?.(this.controller.signal);
    if (update?.context?.tools) this.state.tools = update.context.tools;
    if (update?.model) this.state.model = update.model;
    if (update?.messages?.length) {
      for (const message of update.messages) if (message.role === "system" && message.sections?.skoob_runtime !== undefined) this.currentPrompt = message.sections.skoob_runtime ?? "";
      await this.importMessages(update.messages);
    }
    this.installBusiness();
    this.lastTurn = undefined;
  }

  private installBusiness(): void {
    const tools: ToolRegistration[] = this.state.tools.map(tool => ({
      name: tool.name, description: tool.description, parameters: tool.parameters,
      prepareArguments: tool.prepareArguments,
      // Existing business tools own pagination/output budgets. Do not silently
      // introduce Pi CLI's default 50KB/2000-line cut while migrating them.
      outputLimits: { maxBytes: Infinity, maxLines: Infinity },
      structuredOutputSchema: tool.outputSchema,
      replay: tool.replay === "safe" ? "safe" : "unsafe", executionMode: tool.executionMode,
      execute: async (args, api, context): Promise<ToolExecutionResult> => {
        const signal = context.abortSignal;
        const assistantMessage = this.lastAssistant ?? [...this.state.messages].reverse().find(m => m.role === "assistant") as AssistantMessage;
        const toolCall = { type: "toolCall" as const, id: api.callId, name: tool.name, arguments: args as import("@earendil-works/pi-ai").JsonObject };
        const callContext = { assistantMessage, toolCall, args, context: this.agentContext() };
        const before = await this.configuration.beforeToolCall?.(callContext, signal);
        if (before?.block) {
          return { output: [{ type: "text", text: before.reason ?? "Tool call blocked" }], isError: true,
            ...(before.terminate ? { control: { terminate: true } } : {}) };
        }
        let result: Awaited<ReturnType<typeof tool.execute>>;
        try {
          result = await tool.execute(api.callId, args, signal, partial => {
            if (partial.details !== undefined) void api.details(json(partial.details), context).catch(() => undefined);
          });
        } catch (error) {
          signal?.throwIfAborted();
          result = { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], details: {}, isError: true,
            // The existing business scheduler uses this explicit signal when a
            // preceding call is waiting or needs user action; preserve its stop.
            ...(error instanceof Error && "code" in error && error.code === "TOOL_SKIPPED" ? { terminate: true } : {}) };
        }
        const after = await this.configuration.afterToolCall?.({ ...callContext, result, isError: result.isError ?? false }, signal);
        const merged = withToolRecovery(this.recoveryMessages(), tool.name, { ...result, ...after }, this.recoveryScope);
        return { output: merged.content, ...(merged.details === undefined ? {} : { details: json(merged.details) }),
          ...(tool.outputSchema && merged.structuredContent !== undefined ? { structuredOutput: json(merged.structuredContent) } : {}),
          isError: merged.isError ?? false, ...(merged.usage ? { usage: merged.usage } : {}),
          ...(merged.terminate ? { control: { terminate: true } } : {}) };
      },
    }));
    this.registry.install(defineExtension({ name: "skoob.business", tools,
      sections: [section("skoob_runtime", () => this.currentPrompt, { tag: false }),
        section("skoob_continuation", () => this.continuation || undefined, { tag: false })],
      hooks: [hook(GenerationTask, {
        beforeRequest: async request => {
          try {
            await this.eventLine;
            if (this.projectionError) throw this.projectionError;
            await this.conversation!.commit(async tx => {
              (await tx.doc(SkoobRuntimeDoc, this.conversation!.id)).pendingEvidence = null;
            }, BACKGROUND_CONTEXT);
            const source = this.state.messages;
            const transformed = this.configuration.transformContext
              ? await this.configuration.transformContext(source, this.controller.signal) : source;
            // Model conversion may adapt gateway tool results; native transcript remains intact.
            const converted = this.configuration.convertToLlm ? await this.configuration.convertToLlm(
              preserveSystemMessages(request.messages as AgentMessage[], transformed)) : transformed as Message[];
            return { messages: preserveSystemMessages(request.messages as AgentMessage[], converted) as Message[] };
          } catch (error) {
            // These are the host's existing persistence/context failures. A
            // native hook report must not turn them into an untransformed request.
            this.projectionFailed(error); throw error;
          }
        },
        onYield: async answer => {
          this.lastTurn = this.turnContext(answer);
          const decision = await this.configuration.finishTurn?.(this.lastTurn, this.controller.signal);
          if (decision?.action === "continue") {
            this.continuation = CONTINUE_INPUT;
            await this.refresh();
            return { continue: this.continuation };
          }
        },
        afterTools: async () => {
          await this.eventLine;
          await this.endTurn();
          if (this.lastAssistant) {
            this.lastTurn = this.turnContext(this.lastAssistant);
            await this.configuration.finishTurn?.(this.lastTurn, this.controller.signal);
          }
          await this.refresh();
        },
      })],
    }));
  }

  private async importMessages(messages: AgentMessage[], resumeEvidence = false): Promise<void> {
    if (!messages.length && this.durable.historyRevision === undefined) return;
    await this.conversation!.commit(async tx => {
      for (const message of messages) {
        const previous = message.role === "toolResult" ? [...this.entryRecords.values()].reverse().find(entry =>
          entry.model?.some(old => old.role === "toolResult" && old.toolCallId === message.toolCallId)) : undefined;
        const entry = await tx.appendEntry(this.conversation!.id, {
          kind: "skoob.history", data: { message: json(message) },
          ...(["system", "user", "assistant", "toolResult"].includes(message.role) ? { model: [message as Message] } : {}),
          ...(previous ? { edits: [{ target: previous.id, action: "omit" as const }] } : {}),
        });
        if (resumeEvidence && message.role !== "system") (await tx.doc(SkoobRuntimeDoc, this.conversation!.id)).pendingEvidence = entry.id;
      }
      if (this.durable.historyRevision !== undefined) (await tx.doc(SkoobRuntimeDoc, this.conversation!.id)).references.legacyThroughSeq = this.durable.historyRevision;
    }, BACKGROUND_CONTEXT);
  }
  private requestId(message: AgentMessage): string {
    return `${this.durable.runId}:${"generalMessageId" in message ? String(message.generalMessageId) : messageKey(message)}`;
  }
  private async admit(message: AgentMessage, mode: "steer" | "followUp" = "steer"): Promise<void> {
    if (message.role !== "user") { await this.importMessages([message]); return; }
    await this.conversation!.submit({ type: "input", content: message.content,
      requestId: this.requestId(message), whenBusy: mode,
      entry: { kind: "skoob.input", data: { message: json(message) } },
    }, BACKGROUND_CONTEXT);
  }
  private async drain(): Promise<void> {
    while (this.pending.length) {
      const next = this.pending[0]!;
      await this.admit(next.message, next.mode); this.pending.shift();
    }
  }
  private projectionFailed(error: unknown): void {
    // A cancelled host observer is expected while Conversation.abort() drains
    // its native abort handlers. Closing here would strand their checkpoints.
    if (this.controller.signal.aborted) return;
    this.projectionError ??= error;
    this.controller.abort(error);
    void this.harness?.close(BACKGROUND_CONTEXT).catch(() => undefined);
  }

  private async project(events: readonly DurableEvent[]): Promise<void> {
    for (const event of events) {
      if (event.type === "snapshot") {
        for (const entry of event.entries) for (const edit of entry.edits ?? []) if (edit.action === "omit") this.omittedEntries.add(edit.target);
        for (const entry of event.entries) await this.projectEntry(entry);
      } else if (event.type === "message_end" || event.type === "entry_appended") await this.projectEntry(event.entry);
      else if (event.type === "message_start") {
        if (event.message.role === "assistant") this.partial = structuredClone(event.message);
        await this.publish(event);
        if (this.partial) await this.publishPartial();
      } else if (event.type === "message_update" && this.partial) {
        for (const change of event.changes) {
          if (change.type === "message") this.partial = structuredClone(change.message);
          else if ("block" in change) this.partial.content[change.contentIndex] = structuredClone(change.block);
          else if (change.type === "text_delta" || change.type === "thinking_delta") {
            const block = this.partial.content[change.contentIndex];
            if (block?.type === "text" && change.type === "text_delta") block.text += change.delta;
            else if (block?.type === "thinking" && change.type === "thinking_delta") block.thinking += change.delta;
          }
        }
        this.partial.usage = structuredClone(event.usage);
        await this.publishPartial();
      } else if (event.type === "turn_start") {
        this.roundResults = []; await this.publish(event);
      } else if (event.type === "turn_end" && this.lastAssistant) {
        await this.endTurn();
      } else if (event.type === "tool_execution_start") {
        await this.publish({ type: event.type, toolCallId: event.toolCallId, toolName: event.toolName, args: event.args });
      } else if (event.type === "tool_execution_update") {
        await this.publish({ type: event.type, toolCallId: event.toolCallId, toolName: event.toolName, args: {}, partialResult: { details: event.details } });
      } else if (event.type === "tool_execution_end" && event.entry) {
        const result = event.entry.model?.find(message => message.role === "toolResult") as ToolResultMessage | undefined;
        if (result) await this.publish({ type: event.type, toolCallId: event.toolCallId, toolName: event.toolName, result, isError: result.isError });
      }
    }
  }
  private async endTurn(): Promise<void> {
    if (!this.lastAssistant) return;
    const key = messageKey(this.lastAssistant);
    if (this.endedTurns.has(key)) return;
    this.endedTurns.add(key);
    await this.publish({ type: "turn_end", message: this.lastAssistant, toolResults: this.roundResults });
  }
  private async publishPartial(): Promise<void> {
    if (!this.partial) return;
    const partial = structuredClone(this.partial);
    for (const [contentIndex, block] of partial.content.entries()) {
      if (block.type === "text" || block.type === "thinking") await this.publish({ type: "message_update", message: partial,
        assistantMessageEvent: { type: block.type === "text" ? "text_delta" : "thinking_delta", contentIndex, delta: "", partial } });
      else if (block.type === "toolCall") await this.publish({ type: "message_update", message: partial,
        assistantMessageEvent: { type: "toolcall_start", contentIndex, partial } });
    }
  }
  private async projectEntry(entry: EntryRecord): Promise<void> {
    this.entryRecords.set(entry.id, entry);
    for (const edit of entry.edits ?? []) if (edit.action === "omit") {
      this.omittedEntries.add(edit.target);
      const old = this.entryRecords.get(edit.target);
      if (old) {
        const removed = new Set(entryMessages(old).map(messageKey));
        this.state.messages = this.state.messages.filter(message => !removed.has(messageKey(message)));
      }
    }
    if (this.seenEntries.has(entry.id)) return;
    this.seenEntries.add(entry.id);
    if (this.omittedEntries.has(entry.id)) return;
    for (const message of entryMessages(entry)) {
      this.state.messages = [...this.state.messages, message];
      if (message.role === "assistant") { this.lastAssistant = message as AssistantMessage; this.partial = undefined; }
      if (message.role === "toolResult") this.roundResults.push(message as ToolResultMessage);
      if (!this.projectedKeys.has(messageKey(message))) {
        this.projectedKeys.add(messageKey(message));
        await this.publish({ type: "message_end", message });
      }
    }
  }

  private async run(messages: AgentMessage[]): Promise<void> {
    const context = BACKGROUND_CONTEXT;
    let events: Awaited<ReturnType<typeof watchEvents>> | undefined;
    let storageEnd: Promise<unknown> | undefined;
    try {
      this.controller.signal.throwIfAborted();
      this.installBusiness();
      const model = this.state.model;
      const models = createModels();
      const stream: NonNullable<Parameters<typeof createProvider>[0]["api"]> = {
        stream: (_model, transcript, options) => this.providerStream(transcript, options),
        streamSimple: (_model, transcript, options) => this.providerStream(transcript, options),
      };
      models.setProvider(createProvider({ id: HOST_MODEL.provider, auth: { apiKey: { name: "Skoob model host", resolve: async () => ({ auth: {} }) } },
        models: [{ ...model, id: HOST_MODEL.modelId, provider: HOST_MODEL.provider }], api: stream }));
      const storage = await this.durable.openStorage();
      this.harness = await Harness.open(storage, { models, registry: this.registry,
        // Existing Skoob profiles own context compression and provider retry/accounting.
        settings: { toolExecution: this.configuration.toolExecution, compaction: { enabled: false }, retry: { enabled: false } },
      }, context);
      storageEnd = this.harness.closed.then(end => {
        if (end.reason === "failed") this.durable.onStorageFailure?.(end.error);
      });
      this.conversation = await this.harness.root(context, { agent: { model: HOST_MODEL } });
      this.ready();
      await this.durable.onConversation?.(this.conversation);
      this.controller.signal.throwIfAborted();
      await this.conversation.configure({ model: HOST_MODEL }, context);
      await this.conversation.commit(async tx => {
        const doc = await tx.doc(SkoobRuntimeDoc, this.conversation!.id);
        doc.runId = this.durable.runId;
        doc.references = { ...doc.references, ...this.durable.references, provider: model.provider, modelId: model.id };
      }, context);
      const view = await this.conversation.context(context);
      const nativeMessages = view.entries.flatMap(entryMessages);
      const keys = new Set(nativeMessages.map(messageKey));
      if (this.durable.replayHistoryEvents === false) for (const key of keys) this.projectedKeys.add(key);
      for (const entry of view.entries) this.entryRecords.set(entry.id, entry);
      await this.importMessages(this.state.messages.filter(message => !keys.has(messageKey(message))), true);
      await this.conversation.commit(async tx => {
        const doc = await tx.doc(SkoobRuntimeDoc, this.conversation!.id);
        if (doc.toolRecovery?.scope !== this.recoveryScope) {
          const tail = await tx.scanEntries({ conversationId: this.conversation!.id, order: "descending" }, 1);
          doc.toolRecovery = { scope: this.recoveryScope, afterEntry: tail.items[0]?.id ?? 0 };
        }
        this.recoveryAfterEntry = doc.toolRecovery!.afterEntry;
      }, context);
      events = await watchEvents(this.harness, this.conversation.id, context);
      this.state.messages = [];
      // Snapshot is also the replay of a native commit whose UI projection was interrupted.
      await this.project([events.snapshot]);
      events.start(batch => {
        const delivery = this.eventLine.then(() => this.project(batch));
        this.eventLine = delivery.catch(error => this.projectionFailed(error));
        return delivery;
      });
      await this.publish({ type: "agent_start" });
      for (const message of messages) await this.admit(message);
      await this.drain();
      if (!messages.some(message => message.role === "user")) {
        // Migration of an already-placed legacy input. Attach it to a native
        // generation without adding a synthetic user message or resetting delivery.
        let cursor, hasNativeRun = false;
        do {
          const page = await storage.scanSubmissions({ conversationId: this.conversation.id }, 256, cursor, context);
          hasNativeRun = page.items.some(input => input.requestId?.startsWith(`${this.durable.runId}:`));
          cursor = page.next;
        } while (cursor && !hasNativeRun);
        await this.conversation.commit(async tx => {
          const state = await tx.doc(SkoobRuntimeDoc, this.conversation!.id);
          const live = await tx.doc(LiveDoc, this.conversation!.id);
          if (live.run) { state.pendingEvidence = null; return; }
          if (hasNativeRun && state.pendingEvidence === null && !this.durable.resumeAttempt) return;
          const requestId = `${this.durable.runId}:resume:${this.durable.resumeAttempt ? `retry:${this.durable.resumeAttempt}` : state.pendingEvidence ?? "legacy"}`;
          const existing = await tx.submissionByRequest(this.conversation!.id, requestId);
          if (existing) return;
          const entries = await tx.scanEntries({ conversationId: this.conversation!.id, order: "descending" }, 1);
          const inputEntry = entries.items[0];
          if (!inputEntry) return;
          const input = await tx.createSubmission({ type: "input", conversationId: this.conversation!.id,
            requestId, status: "placed", entry: inputEntry.id });
          const taskId = await tx.createTask(GenerationTask, {}, { ownership: { kind: "conversation" } });
          live.run = { taskId, inputs: [input.id] };
          state.pendingEvidence = null;
        }, context);
      }
      this.harness.resume();
      await this.conversation.waitForIdle(withAbortSignal(this.controller.signal, context));
      await this.eventLine;
      // Idle and watch delivery settle independently. Read the final committed
      // frame so a slow UI projection cannot lose the last tool receipt or answer.
      const settled = await this.conversation.context(context);
      await this.eventLine;
      for (const entry of settled.entries) await this.projectEntry(entry);
      if (this.projectionError) throw this.projectionError;
      let cursor;
      do {
        const page = await storage.scanSubmissions({ conversationId: this.conversation.id, order: "descending" }, 256, cursor, context);
        const latest = page.items.find(input => input.requestId?.startsWith(`${this.durable.runId}:`));
        if (latest) {
          if (latest.status === "unanswered") throw new Error(latest.detail === undefined
            ? `Pi task ended without an answer: ${latest.reason}`
            : typeof latest.detail === "string" ? latest.detail : JSON.stringify(latest.detail));
          break;
        }
        cursor = page.next;
      } while (cursor);
      await this.publish({ type: "agent_end", messages: this.state.messages });
      const failure = toolRecoveryFailure(this.recoveryMessages(), this.recoveryScope);
      if (failure) throw failure;
    } finally {
      this.ready();
      await this.closing;
      await this.harness?.close(context);
      await events?.stop();
      await this.eventLine;
      await storageEnd;
    }
  }

  private providerStream(transcript: import("@earendil-works/pi-ai").TranscriptContext,
    options?: import("@earendil-works/pi-ai").SimpleStreamOptions) {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      try {
        const failure = toolRecoveryFailure(this.recoveryMessages(), this.recoveryScope);
        if (failure) throw failure;
        const upstream = await this.configuration.streamFn(this.state.model, transcript, {
          ...options, apiKey: await this.configuration.getApiKey?.(this.state.model.provider),
          onPayload: this.configuration.onPayload, onResponse: this.configuration.onResponse,
          onProviderStreamEvent: this.configuration.onProviderStreamEvent,
        });
        for await (const event of upstream) stream.push(event);
        stream.end(await upstream.result());
      } catch (error) {
        const model = this.state.model;
        const message: AssistantMessage = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
          stopReason: options?.signal?.aborted ? "aborted" : "error", timestamp: Date.now(), errorMessage: error instanceof Error ? error.message : String(error),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        stream.push({ type: "error", reason: message.stopReason as "error" | "aborted", error: message }); stream.end(message);
      }
    })();
    return stream;
  }
}
