import { createHash } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { waitForRuntimeOperation, type NativeSubtaskRequest, type NativeSubtaskResult } from "@skoob/core";
import type { NativeTaskInvocation } from "./task-executor.js";

export const YIELD_DESCRIPTION = "Submit subagent output. Submit success as {\"data\":<your output>} or failure as {\"error\":\"message\"}. Omit `type` for a terminal result. A non-empty string array in `type` submits incremental sections; a string is terminal.";
export const toolResult = (value: unknown) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value ?? null) }], details: value,
  ...(value && typeof value === "object" && "isError" in value && value.isError === true ? { isError: true } : {}) });

export function createExecutorTools(options: {
  input: NativeTaskInvocation; signal: AbortSignal;
  append(type: string, data: Record<string, unknown>): Promise<void>;
  onYield(callId: string, data: unknown, error?: string, type?: string | string[]): void | Promise<void>;
}) {
  const { input, signal } = options;
  const tools: AgentTool[] = input.request.tools.map(tool => ({ ...tool, label: tool.name, replay: "safe", parameters: tool.parameters as AgentTool["parameters"],
    async execute(callId, args) { signal.throwIfAborted(); await waitForRuntimeOperation(input.assertActive, signal); const result = await waitForRuntimeOperation(() => input.invoke(callId, tool.name, args, signal), signal); signal.throwIfAborted(); await waitForRuntimeOperation(input.assertActive, signal); return toolResult(result); },
  }));
  tools.push({ name: "yield", replay: "safe", label: "Yield", description: YIELD_DESCRIPTION,
    parameters: { type: "object", properties: { data: input.request.outputSchema ?? {}, error: { anyOf: [{ type: "string" }, { type: "null" }] },
      type: { anyOf: [{ type: "string" }, { type: "array", minItems: 1, items: { type: "string" } }, { type: "null" }] } }, additionalProperties: false } as AgentTool["parameters"],
    async execute(callId, raw) {
      const args = raw as { data?: unknown; error?: string | null; type?: string | string[] | null };
      const error = args.error?.trim() || undefined;
      if (!Object.hasOwn(args, "data") && !error) throw new Error("Submit data or a non-empty error");
      await options.onYield(callId, args.data, error, args.type ?? undefined);
      return toolResult({ status: error ? "aborted" : "success", data: args.data, ...(error ? { error } : {}) });
    },
  });
  const jobs = new Set<Promise<NativeSubtaskResult[]>>();
  let dispatchFailure: Error | undefined;
  if (input.subtask) {
    const item = { type: "object", properties: { agent: { type: "string" }, task: { type: "string", minLength: 1 }, name: { type: "string" },
      continueTaskId: { type: "string" }, outputSchema: { type: "object", additionalProperties: true }, model: { type: "string" }, isolated: { type: "boolean" } }, required: ["task"] };
    if (input.subtask.binding.depth < input.subtask.binding.maxDepth) tools.push({ name: "task", replay: "safe", label: "Task",
      description: "Delegate scoped work to skoob-task. Supply task or a tasks batch with shared context. To continue the same child, supply continueTaskId and a follow-up task. Child work uses the host-selected model and permissions.",
      parameters: { type: "object", properties: { ...item.properties, context: { type: "string" }, tasks: { type: "array", minItems: 1, items: item } }, additionalProperties: false } as AgentTool["parameters"],
      async execute(parentCallId, raw) {
        const args = raw as Record<string, any>;
        if (args.task && args.tasks || args.tasks && args.continueTaskId) throw new Error("Use either task or tasks");
        const items: Record<string, any>[] = args.tasks ?? [args];
        if (args.tasks && !args.context?.trim()) throw new Error("Batch tasks require shared context");
        const names = items.map((item, i) => String(item.name ?? `task-${i}`).trim());
        if (new Set(names.map(name => name.toLowerCase())).size !== names.length) throw new Error("Duplicate task name");
        const requests: NativeSubtaskRequest[] = items.map((item, index) => {
          if (!item.task?.trim() || item.agent && item.agent !== "skoob-task" || item.isolated) throw new Error("SUBTASK_DISPATCH_SCOPE");
          const id = names[index]!;
          const continuation = item.continueTaskId;
          if (continuation && !/^[a-zA-Z0-9_-]+$/.test(continuation)) throw new Error("SUBTASK_CONTINUATION_ID_INVALID");
          const callId = `omp:${createHash("sha256").update(continuation ? `${parentCallId}\0continue\0${continuation}\0${index}` : `${parentCallId}\0${id}\0${index}`).digest("hex")}`;
          const common = { callId, ...(item.outputSchema ? { outputSchema: item.outputSchema } : {}), ...(item.model ? { modelOverride: item.model } : {}) };
          return continuation ? { ...common, kind: "continue" as const, taskId: continuation, message: [args.context, item.task].filter(Boolean).join("\n\n") }
            : { ...common, id, index, task: item.task, context: args.context, agentName: "skoob-task", isolated: false };
        });
        const job = Promise.all(requests.map(async request => {
          signal.throwIfAborted(); await waitForRuntimeOperation(input.assertActive, signal);
          try {
            const result = await waitForRuntimeOperation(() => input.subtask!.invoke(request, signal), signal);
            await waitForRuntimeOperation(() => options.append("custom", { customType: "skoob_subtask_result", data: { taskId: result.taskId, executionEpoch: result.executionEpoch,
              inputDigest: result.inputDigest, callId: request.callId, kind: request.kind ?? "dispatch", status: result.status, receiptDigest: result.receiptDigest } }), signal);
            return result;
          } catch (error) { dispatchFailure = error instanceof Error ? error : new Error(String(error)); throw error; }
        }));
        jobs.add(job);
        try { const result = await waitForRuntimeOperation(() => job, signal); return toolResult(args.tasks ? result : result[0]); }
        finally { jobs.delete(job); }
      },
    });
    tools.push({ name: "wait", replay: "safe", label: "Wait", description: "Wait for pending scoped child tasks.", parameters: { type: "object", properties: {}, additionalProperties: false } as AgentTool["parameters"],
      async execute() { signal.throwIfAborted(); return toolResult(jobs.size ? (await waitForRuntimeOperation(() => Promise.all([...jobs]), signal)).flat() : { status: "idle", message: "No pending child tasks" }); },
    });
  }
  return { tools, async drain() {
    try { await waitForRuntimeOperation(() => Promise.allSettled([...jobs]), signal); }
    catch (error) { if (!signal.aborted) throw error; }
  }, failure: () => dispatchFailure };
}
