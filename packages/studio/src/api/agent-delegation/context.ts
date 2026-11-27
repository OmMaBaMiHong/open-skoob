import {
  DelegationContextSchema,
  DelegatedTaskSpecSchema,
  NATIVE_MEMORY_TOOLS,
  type ContextManifest,
  type DelegatedTaskSpec,
  type SkoobNativeModel,
  type SkoobNativeTool,
} from "@skoob/core";
import { subtaskDigest } from "@skoob/core/db";

export interface DelegatedTaskSpecInput {
  taskId?: string;
  parent: DelegatedTaskSpec["parent"];
  context: Omit<ContextManifest, "id" | "allowedToolNames">;
  purpose: DelegatedTaskSpec["purpose"];
  instruction: string;
  systemPrompt: string;
  outputContract: string;
  budgetRef: string;
  selectedModel: { service: string; model: SkoobNativeModel };
  tools: SkoobNativeTool[];
  /** Pinned source bytes/hashes and confirmed artifact versions, supplied by the parent. */
  inputs: unknown;
  promptVersion: string;
  toolContractVersion: string;
}

export function nativeModelBindingId(service: string, model: SkoobNativeModel): string {
  if (!service.trim() || !model.id.trim() || !model.baseUrl.trim()) throw new Error("SUBTASK_MODEL_BINDING_REQUIRED");
  return `model-${subtaskDigest({ service, model })}`;
}

/** Pure manifest construction: it reads no memory store, ambient model config or credentials. */
export function buildDelegatedTaskSpec(input: DelegatedTaskSpecInput) {
  const modelBinding = {
    id: nativeModelBindingId(input.selectedModel.service, input.selectedModel.model),
    service: input.selectedModel.service,
    model: structuredClone(input.selectedModel.model),
  };
  const tools = [...input.tools].sort((a, b) => a.name.localeCompare(b.name));
  if (new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error("SUBTASK_TOOL_NAME_COLLISION");
  const nativeMemoryNames = new Set<string>(NATIVE_MEMORY_TOOLS.map(tool => tool.name));
  if (tools.some(tool => !/^skoob_[a-zA-Z][a-zA-Z0-9_]*$/.test(tool.name) && !nativeMemoryNames.has(tool.name))) throw new Error("SUBTASK_TOOL_NOT_ALLOWED");
  const manifest = {
    ...input.context,
    evidence: [...input.context.evidence].sort((a, b) => subtaskDigest(a).localeCompare(subtaskDigest(b))),
    allowedToolNames: tools.map(tool => tool.name),
  };
  const context = DelegationContextSchema.parse({ ...manifest, id: `context-${subtaskDigest(manifest)}` });
  const digestInput = {
    parent: input.parent, context, purpose: input.purpose,
    instruction: input.instruction, systemPrompt: input.systemPrompt,
    modelBinding, tools, inputs: input.inputs,
    promptVersion: input.promptVersion, toolContractVersion: input.toolContractVersion,
    outputContract: input.outputContract, budgetRef: input.budgetRef,
  };
  const inputDigest = subtaskDigest(digestInput);
  const spec = DelegatedTaskSpecSchema.parse({
    taskId: input.taskId ?? `subtask-${subtaskDigest({ parent: input.parent, inputDigest }).slice(0, 40)}`,
    parent: input.parent, context, purpose: input.purpose,
    instruction: input.instruction, systemPrompt: input.systemPrompt,
    modelBindingId: modelBinding.id, inputDigest,
    outputContract: input.outputContract, budgetRef: input.budgetRef,
  });
  return { spec, modelBinding };
}
