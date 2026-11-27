import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { classifyToolError } from "../../workflow/retry-policy.js";

/** Corrections after the first failed call, scoped to this execution, not the book. */
export const TOOL_CORRECTION_LIMIT = 3;
type Result = Awaited<ReturnType<AgentTool["execute"]>>;
type Recovery = { scope: string; kind: "correctable" | "transient" | "terminal"; failures: number; stopped: boolean; message: string };
function recovery(result: { details?: unknown }): Recovery | undefined {
  return (result.details as { recovery?: Recovery } | undefined)?.recovery;
}
function errorText(result: { details?: unknown; content: Result["content"] }): string {
  const details = result.details as { message?: unknown; error?: unknown } | undefined;
  const text = details?.message ?? details?.error;
  return typeof text === "string" ? text : result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
}
function failuresBefore(messages: readonly AgentMessage[], name: string, scope: string): number {
  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === "user") break;
    if (message.role !== "toolResult" || message.toolName !== name) continue;
    const previous = recovery(message);
    if (previous && previous.scope !== scope || !message.isError) break;
    count++;
  }
  return count;
}

/** Read the native durable transcript; no process-local counter, cooldown or user gate. */
export function withToolRecovery(messages: readonly AgentMessage[], name: string, result: Result, scope: string): Result {
  const failed = result.isError || (result.details as { status?: string } | undefined)?.status === "failed";
  if (!failed || result.terminate) return result;
  const message = errorText(result);
  const kind = classifyToolError(message);
  const failures = failuresBefore(messages, name, scope) + 1;
  const stopped = kind !== "correctable" || failures > TOOL_CORRECTION_LIMIT;
  return { ...result, isError: true, details: { ...(result.details as object ?? {}), recovery: { scope, kind, failures, stopped, message } satisfies Recovery },
    ...(stopped ? { terminate: true } : {}) };
}

/** Includes native argument-validation errors, which do not enter a business tool body. */
export function toolRecoveryFailure(messages: readonly AgentMessage[], scope: string): Error | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === "user" || message.role === "assistant" && message.stopReason !== "error") break;
    if (message.role !== "toolResult" || !message.isError) continue;
    const saved = recovery(message);
    if (saved && saved.scope !== scope) continue;
    const text = saved?.message ?? errorText(message);
    if (saved?.stopped || !saved && (classifyToolError(text) !== "correctable" || failuresBefore(messages.slice(0, i + 1), message.toolName, scope) > TOOL_CORRECTION_LIMIT)) {
      return new Error(text || "工具调用纠错未成功，已有进度已保存，请重试。");
    }
  }
  return undefined;
}
