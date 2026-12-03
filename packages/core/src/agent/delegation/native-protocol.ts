/** Internal JSON-lines pipe contract. No HTTP listener or user-facing OMP endpoint. */
import type { ContextPacket } from "./memory-contracts.js";
import type { NativeMemoryBinding, NativeMemoryOperation } from "./native-memory-contracts.js";
export type { NativeMemoryBinding, NativeMemoryOperation, NativeMemoryPreparation } from "./native-memory-contracts.js";
export { NATIVE_MEMORY_TOOLS } from "./native-memory-contracts.js";
import type { NativeSessionBinding, NativeSessionCheckpoint, NativeSessionOperation } from "./session-contracts.js";
export type { NativeSessionBinding, NativeSessionCheckpoint, NativeSessionOperation } from "./session-contracts.js";
export const SKOOB_TASK_PROTOCOL_VERSION = 1 as const;

export interface SkoobNativeModel {
  id: string;
  api: 'openai-completions' | 'openai-responses' | 'anthropic-messages';
  baseUrl: string;
  reasoning?: boolean;
  contextWindow: number;
  maxTokens: number;
  outputLimitKnown?: boolean;
  compat?: Record<string, unknown>;
  headers?: Record<string, string>;
  requestOptions?: SkoobNativeRequestOptions;
}

export interface SkoobNativeTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** Only request-policy fields may cross this boundary; model, messages, tools and credentials stay host-owned. */
export const SKOOB_NATIVE_POLICY_FIELDS = [
  'thinking', 'enable_thinking', 'reasoning', 'reasoning_effort', 'reasoning_split', 'chat_template_kwargs', 'output_config',
] as const;
export interface SkoobNativeRequestOptions {
  maxTokens?: number;
  temperature?: number;
  thinkingLevel: 'off' | 'inherit' | 'medium';
  thinkingBudget?: number;
  payloadPatch?: Record<string, unknown>;
}

export interface SkoobNativeTaskStart {
  type: 'start';
  protocolVersion: 1;
  taskId: string;
  attempt: number;
  /** Lease generation, independent of the stable task/tool attempt identity. */
  executionEpoch?: number;
  /** Host-validated PG checkpoint; requires an existing bound native session. */
  resumeCheckpoint?: string;
  inputDigest: string;
  directory: string;
  task: string;
  systemPrompt: string;
  context?: string;
  /** Persisted host snapshot; no credentials or executable grant callbacks cross the pipe. */
  contextPacket?: ContextPacket;
  /** Host-issued binding for the native PostgreSQL session, when enabled. */
  sessionBinding?: NativeSessionBinding;
  memoryBinding?: NativeMemoryBinding;
  subtaskBinding?: NativeSubtaskBinding;
  tools: SkoobNativeTool[];
  model: SkoobNativeModel;
  outputSchema?: Record<string, unknown>;
  maxRuntimeMs?: number;
  maxTokens?: number;
  temperature?: number;
  /** Reserved for completion-mode parity. Native yield mode explicitly rejects this option. */
  responseFormat?: Record<string, unknown>;
}

export type SkoobNativeHostMessage = SkoobNativeTaskStart
  | { type: 'cancel'; reason?: string }
  | { type: 'tool_result'; requestId: string; result?: unknown; error?: string }
  | { type: 'model_authorization'; requestId: string; allowed: boolean; error?: string }
  | { type: 'session_result'; requestId: string; result?: unknown; error?: string }
  | { type: 'memory_result'; requestId: string; result?: unknown; error?: string }
  | { type: 'subtask_result'; requestId: string; result?: NativeSubtaskResult; error?: string };

export interface NativeSubtaskBinding {
  version: 1;
  depth: number;
  maxDepth: number;
  agentName: 'skoob-task';
}
/** Assignment intent only. Identity, memory, model credentials and root grants stay in the host. */
export interface NativeSubtaskDispatchRequest {
  /** Omitted by the original protocol; retained as an implicit dispatch for wire compatibility. */
  kind?: 'dispatch';
  callId: string;
  id: string;
  index: number;
  task: string;
  description?: string;
  context?: string;
  outputSchema?: Record<string, unknown>;
  agentName: string;
  modelOverride?: string;
  isolated?: boolean;
}
/** A new message to the same host-owned PG child task, authorized by the current parent runner. */
export interface NativeSubtaskContinuationRequest {
  kind: 'continue';
  /** Idempotency key for this follow-up turn. */
  callId: string;
  /** Host task ID; the host validates that it is a direct child of the current parent task. */
  taskId: string;
  /** Follow-up input appended to the child's existing session. */
  message: string;
  /** Must match the schema already frozen on the immutable child task specification. */
  outputSchema?: Record<string, unknown>;
  /** Must match the model already frozen on the immutable child task specification. */
  modelOverride?: string;
}
export type NativeSubtaskRequest = NativeSubtaskDispatchRequest | NativeSubtaskContinuationRequest;
export interface NativeSubtaskResult {
  taskId: string;
  /** Current execution generation for the host-owned PG task. */
  executionEpoch: number;
  inputDigest: string;
  receiptDigest: string;
  status: SkoobNativeTaskReceipt['status'];
  output: string;
  usage: SkoobNativeUsage;
  requests: number;
  durationMs: number;
  finishReason: string;
  error?: string;
  nativeSessionRef?: string;
}

export interface SkoobNativeUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

export interface SkoobNativeTaskReceipt {
  status: 'completed' | 'partial' | 'needs_input' | 'failed' | 'cancelled' | 'uncertain';
  output: string;
  result?: unknown;
  usage: SkoobNativeUsage;
  finishReason: string;
  nativeSessionRef?: string;
  nativeOutputRef?: string;
  error?: string;
}

type Event =
  | { type: 'subtask_request'; requestId: string; request: NativeSubtaskRequest }
  | { type: 'subtask_cancel'; targetRequestId: string }
  | { type: 'tool_request'; requestId: string; callId: string; name: string; args: unknown }
  | { type: 'model_request'; requestId: string; model: string; api: SkoobNativeModel['api'] }
  | { type: 'session_request'; requestId: string; operation: NativeSessionOperation }
  | { type: 'memory_request'; requestId: string; callId: string; operation: NativeMemoryOperation }
  | { type: 'model_result'; requestId: string; model: string; usage: SkoobNativeUsage; stopReason: string; taskTurn?: boolean;
      requestedThinking?: boolean; appliedThinkingMode?: 'enabled' | 'disabled' | 'low';
      gatewayRequestId?: string; httpStatus?: number; error?: string }
  | { type: 'progress'; status: string; currentTool?: string; requests: number; tokens: number }
  | { type: 'result'; result: SkoobNativeTaskReceipt };

export type SkoobNativeRunnerMessage = Event & { protocolVersion: 1; taskId: string; attempt: number; sequence: number };
