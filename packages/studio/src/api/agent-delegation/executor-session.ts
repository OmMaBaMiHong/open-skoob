import { waitForRuntimeOperation } from "@skoob/core";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SkoobNativeTaskStart, NativeSessionCheckpoint, GeneralContextCompaction } from "@skoob/core";
import type { NativeSessionHost } from "./session-host.js";

interface Entry { type: string; id?: string; parentId?: string | null; message?: AgentMessage; firstKeptEntryId?: string; summary?: string; [key: string]: unknown }
/** Decode the active branch without rewriting its immutable raw checkpoint. */
export function decodeExecutorSession(content: string): { entries: Entry[]; branch: Entry[]; messages: AgentMessage[]; leafId: string | null; contextCompaction?: GeneralContextCompaction } {
  if (content && !content.endsWith("\n")) throw new Error("SESSION_INCOMPLETE_TAIL");
  const entries: Entry[] = content.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
  const tree = new Map<string, Entry>();
  let leafId: string | null = null;
  for (const entry of entries) {
    if (["session", "title"].includes(entry.type)) continue;
    if (!entry.id || tree.has(entry.id) || !(entry.parentId === null || typeof entry.parentId === "string" && tree.has(entry.parentId))) throw new Error("SESSION_TREE_INVALID");
    tree.set(entry.id, entry); leafId = entry.id;
  }
  const branch: Entry[] = [];
  for (let id = leafId; id;) { const entry = tree.get(id)!; branch.unshift(entry); id = entry.parentId ?? null; }
  const resetAt = branch.reduce((latest, entry, index) => entry.type === "reset_boundary" ? index : latest, -1);
  if (resetAt >= 0) branch.splice(0, resetAt + 1);
  const messages: AgentMessage[] = [];
  let compactAt = -1;
  for (let index = branch.length - 1; index >= 0; index--) if (branch[index]!.type === "compaction") { compactAt = index; break; }
  let keptAt = 0;
  if (compactAt >= 0) {
    const compact = branch[compactAt]!;
    const preserve = compact.preserveData as Record<string, unknown> | undefined;
    const providerReplay = preserve?.openaiRemoteCompaction || preserve?.anthropicCompaction;
    keptAt = providerReplay ? 0 : compact.firstKeptEntryId === "" ? compactAt + 1 : branch.findIndex(entry => entry.id === compact.firstKeptEntryId);
    if (keptAt < 0) throw new Error("SESSION_COMPACTION_INVALID");
    if (!providerReplay && compact.summary) messages.push({ role: "user", content: `<conversation-summary>\n${compact.summary}\n</conversation-summary>`, timestamp: 0 });
  }
  for (const entry of branch.slice(keptAt)) {
    if (entry.type === "message" && entry.message) {
      if (entry.message.role === "assistant" && ((entry.message as unknown as { retryRecovery?: boolean }).retryRecovery
        || ["error", "aborted"].includes(entry.message.stopReason) && !entry.message.content.length)) continue;
      messages.push(entry.message);
    } else if (entry.type === "custom_message" && (typeof entry.content === "string" || Array.isArray(entry.content))) {
      messages.push({ role: "user", content: entry.content as string, timestamp: 0 });
    }
    else if (entry.type === "branch_summary" && entry.summary) messages.push({ role: "user", content: entry.summary, timestamp: 0 });
  }
  const saved = [...branch].reverse().find(entry => entry.type === "custom" && entry.customType === "skoob_context_compaction");
  return { entries, branch, messages, leafId, ...(saved ? { contextCompaction: saved.data as GeneralContextCompaction } : {}) };
}

export async function openExecutorSession(request: SkoobNativeTaskStart, host?: NativeSessionHost, signal?: AbortSignal) {
  const wait = <T>(operation: () => Promise<T>) => signal ? waitForRuntimeOperation(operation, signal) : operation();
  const file = request.sessionBinding?.path ?? join(request.directory, "native", `${request.taskId}.jsonl`);
  let raw = host ? await wait(() => host.invoke({ op: "readFull", path: file })) as string | null : await wait(() => readFile(file, "utf8").catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }));
  if (request.resumeCheckpoint && !raw) throw new Error("SESSION_RESUME_CHECKPOINT_MISSING");
  if (!raw) {
    const header = JSON.stringify({ type: "session", version: 3, id: randomUUID(), timestamp: new Date().toISOString(), cwd: request.directory }) + "\n";
    raw = header;
    if (host) await wait(() => host.invoke({ op: "writeFull", path: file, content: header, mtimeMs: Date.now() }));
    else { await wait(() => mkdir(join(request.directory, "native"), { recursive: true })); await wait(() => writeFile(file, header, { mode: 0o600 })); }
  }
  const decoded = decodeExecutorSession(raw);
  let leafId = decoded.leafId;
  let line: Promise<unknown> = Promise.resolve();
  const append = (type: string, data: Record<string, unknown>): Promise<void> => {
    const action = line.then(async () => {
      signal?.throwIfAborted();
      const id = randomUUID();
      const recordLine = JSON.stringify({ ...data, type, id, parentId: leafId, timestamp: new Date().toISOString() }) + "\n";
      leafId = id;
      if (host) await wait(() => host.invoke({ op: "append", path: file, line: recordLine, mtimeMs: Date.now() }));
      else { await wait(() => mkdir(join(request.directory, "native"), { recursive: true })); await wait(() => appendFile(file, recordLine, { mode: 0o600 })); }
    });
    line = action;
    return action;
  };
  const runId = JSON.stringify([request.taskId, request.attempt, request.executionEpoch ?? 1, request.task]);
  const inputIndex = decoded.branch.reduce((index, { message }, current) => message?.role === "user"
    && "generalMessageId" in message && message.generalMessageId === runId ? current : index, -1);
  const runMessages = inputIndex < 0 ? [] : decoded.branch.slice(inputIndex).flatMap(entry =>
    entry.type === "message" && entry.message ? [entry.message] : []);
  const lastModelRequest = inputIndex < 0 ? 0 : decoded.branch.slice(inputIndex).reduce((last, entry) =>
    entry.type === "message" && entry.message?.role === "assistant" && typeof entry.modelRequest === "number"
      ? Math.max(last, entry.modelRequest) : last, 0);
  await append("model_change", { provider: request.model.api, modelId: request.model.id, role: "default" });
  await append("session_init", { task: request.task, context: request.context, systemPrompt: request.systemPrompt, ...(request.outputSchema ? { outputSchema: request.outputSchema, outputSchemaMode: "strict" } : {}), tools: [...request.tools.map(tool => tool.name), "yield", ...(request.subtaskBinding ? ["task", "wait"] : [])] });
  if (request.sessionBinding && request.contextPacket) await append("custom", { customType: "skoob_context_packet", data: {
    bindingId: request.sessionBinding.id, packetDigest: request.contextPacket.packetDigest, taskId: request.taskId,
    attempt: request.attempt, inputDigest: request.inputDigest, modelBindingId: request.contextPacket.modelBindingId,
  } });
  return {
    messages: decoded.messages, runMessages, lastModelRequest,
    taskState: decoded.branch.filter(entry => entry.type === "custom" && entry.customType === "skoob_yield" && (entry.data as any)?.runId === runId).at(-1)?.data as { callId?: string; terminal: boolean; yielded?: unknown; yieldError?: string; sections: Record<string, unknown[]> } | undefined,
    contextCompaction: decoded.contextCompaction,
    append,
    async checkpoint() {
      if (!host) return file;
      const checkpoint = await wait(() => host.invoke({ op: "checkpoint" })) as NativeSessionCheckpoint;
      if (!checkpoint?.reference || !/^[a-f0-9]{64}$/.test(checkpoint.contentHash)) throw new Error("SESSION_CHECKPOINT_INVALID");
      return checkpoint.reference;
    },
  };
}
