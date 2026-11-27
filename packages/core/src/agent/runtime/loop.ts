import { type Agent, type AgentOptions, type AgentEvent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { randomUUID } from "node:crypto";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { runtimeSystemUpdate } from "./transcript.js";
import { DurableRuntimeAgent, type DurableRuntimeOptions } from "./durable-agent.js";

const initialSystemPrompts = new WeakMap<Agent, string>();

/** A business supplies context/policy only; the host owns messages and execution. */
export interface RuntimeDomainTurn {
  /** Domain limits are resolved by their existing business configuration. */
  maxTurns?: number;
  toolExecution?: AgentOptions["toolExecution"];
  transformContext?: AgentOptions["transformContext"];
  convertToLlm?: AgentOptions["convertToLlm"];
  streamFn?: AgentOptions["streamFn"];
  getApiKey?: AgentOptions["getApiKey"];
  onEvent?: (event: AgentEvent, signal: AbortSignal) => void | Promise<void>;
  complete?: (messages: AgentMessage[], completedTurns: number) => {
    responseText: string; messages: AgentMessage[]; errorMessage?: string;
  };
}

export interface PreparedRuntimeSession<TResult> {
  /** A host may continue its active native facade within this invocation. */
  agent?: Agent;
  options?: AgentOptions;
  durable?: DurableRuntimeOptions;
  input?: AgentMessage | string;
  images?: Parameters<Agent["prompt"]>[1];
  signal?: AbortSignal;
  onReady?: (agent: Agent) => void | Promise<void>;
  onEvent?: (event: AgentEvent, signal: AbortSignal) => void | Promise<void>;
  complete: (agent: Agent) => TResult | Promise<TResult>;
  fail?: (error: unknown, agent: Agent) => void | Promise<void>;
}

/** The single session lifecycle. Profiles cannot run a model or retry execution. */
export async function runRuntimeSession<TResult>(
  prepare: () => PreparedRuntimeSession<TResult> | Promise<PreparedRuntimeSession<TResult>>,
): Promise<TResult> {
  const session = await prepare();
  session.signal?.throwIfAborted();
  const agent = session.agent ?? createRuntimeAgent(session.options!, session.durable);
  try {
    await executeRuntimeAgent(agent, session);
    return await session.complete(agent);
  } catch (error) {
    await session.fail?.(error, agent);
    throw error;
  }
}

/** Shared loop lifecycle. Business profiles own policy, tools, completion and persistence. */
export function createRuntimeAgent(options: AgentOptions, durable?: DurableRuntimeOptions): Agent {
  // One-shot model helpers also use Harness. Long-lived hosts supply their
  // existing persistent storage; no agent-core execution fallback remains.
  const agent = new DurableRuntimeAgent(options, durable ?? {
    runId: randomUUID(), openStorage: async () => new MemoryStorage(),
  });
  if (options.initialState?.systemPrompt !== undefined) initialSystemPrompts.set(agent, options.initialState.systemPrompt);
  return agent;
}

export async function executeRuntimeAgent(agent: Agent, options: {
  input?: AgentMessage | string;
  images?: Parameters<Agent["prompt"]>[1];
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent, signal: AbortSignal) => void | Promise<void>;
  onReady?: (agent: Agent) => void | Promise<void>;
}): Promise<void> {
  const abort = () => agent.abort();
  options.signal?.throwIfAborted();
  options.signal?.addEventListener("abort", abort, { once: true });
  const unsubscribe = options.onEvent ? agent.subscribe((event, signal) =>
    waitForRuntimeOperation(async () => { await options.onEvent!(event, signal); }, options.signal ?? signal)) : () => {};
  try {
    if (options.onReady) {
      if (options.signal) await waitForRuntimeOperation(async () => { await options.onReady!(agent); }, options.signal);
      else await options.onReady(agent);
    }
    options.signal?.throwIfAborted();
    const prompt = initialSystemPrompts.get(agent);
    const updates = prompt === undefined ? [] : runtimeSystemUpdate(agent.state.messages, prompt);
    if (options.input && getCurrentSystemMessage(agent.state.messages.filter(message => message.role === "system"))?.sections?.skoob_continuation) {
      updates.push({ role: "system", content: "", sections: { skoob_continuation: null }, timestamp: Date.now() });
    }
    const tail = agent.state.messages.at(-1);
    if (!options.input && tail?.role === "assistant" && tail.stopReason === "length") {
      updates.push({ role: "system", content: "", timestamp: Date.now(), sections: {
        skoob_continuation: "The previous response reached its output limit. Continue exactly where it stopped; preserve completed text and tool results. Do not repeat the existing answer. Re-issue any truncated tool call with complete arguments.",
      } });
    }
    if (updates.length) {
      const prompt: AgentMessage[] = typeof options.input === "string"
        ? [{ role: "user", content: [{ type: "text", text: options.input }, ...(options.images ?? [])], timestamp: Date.now() }]
        : options.input ? [options.input] : [];
      await agent.prompt([...updates, ...prompt]);
    } else if (typeof options.input === "string") await agent.prompt(options.input, options.images);
    else if (options.input) await agent.prompt(options.input);
    else await agent.continue();
  } finally {
    unsubscribe();
    options.signal?.removeEventListener("abort", abort);
  }
}

/** Stop waiting when cancelled; the host still owns completion and receipt classification.
 * Late resolution/rejection is observed but cannot resume the caller's tool execution.
 */
export function waitForRuntimeOperation<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason ?? new Error("Operation cancelled")); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    Promise.resolve().then(() => { signal.throwIfAborted(); return operation(); }).then(
      value => { signal.removeEventListener("abort", abort); resolve(value); },
      error => { signal.removeEventListener("abort", abort); reject(error); },
    );
  });
}
