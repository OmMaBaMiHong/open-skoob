import { workflowInteraction } from "@skoob/core/general-agent";
import { requestThinkingOverride, withRequestThinkingOverride } from "@skoob/core";
import { GeneralAgentError, readSourceRow, readDeconstructionInteractionState, isDeconstructionExecuting, isDeconstructionPaused,
  readDeconstructionRecordLifecycle, type GeneralAgentStore } from "@skoob/core/db";
import { assertDeconstructionMutation, readDeconstructionControl } from "../deconstruction-access.js";
import { assertGraphAccessForUser } from "../resource-access.js";
import { withExecutionModel } from "../execution-model.js";
import type { StudioTianwangRuntime } from "../tianwang-runtime.js";
import type { AgentInteractionPort } from "./interaction.js";
import { ownedSource } from "./workflow-tools.js";
type ResumeScope = NonNullable<Parameters<StudioTianwangRuntime["resumeDeconstruction"]>[1]>;

/** The source state machine remains book_catalog; this is only its interaction projection. */
export function createSourceInteraction(store: Pick<GeneralAgentStore, "readExternalExecutionTask">,
  runtime: Pick<StudioTianwangRuntime, "pauseDeconstruction" | "resumeDeconstruction">): AgentInteractionPort {
  return {
    async read(ownerId, binding) {
      if (await readSourceRow(binding.id)) {
        try { await ownedSource(ownerId, binding.id); }
        catch(error) {
          if(error instanceof GeneralAgentError) throw error;
          const lifecycle=await readDeconstructionRecordLifecycle(binding.id);
          if(lifecycle?.deletedAt || lifecycle?.purgeState) throw new GeneralAgentError("RECORD_DELETED","记录已删除，请先在已删除列表恢复；永久删除中的记录不能继续执行。",409);
          throw error;
        }
      }
      else await assertGraphAccessForUser(binding.id, ownerId);
      const [saved, access] = await Promise.all([readDeconstructionInteractionState(binding.id), readDeconstructionControl(ownerId, binding.id)]);
      if (!saved) return workflowInteraction(binding, null, "");
      const { state, revision } = saved;
      const executing = await isDeconstructionExecuting(binding.id);
      const paused = executing ? await isDeconstructionPaused(binding.id) : state.paused;
      const status = executing ? paused ? "paused" : "running"
        : state.hasCompleted || state.stage === "ready" ? "succeeded" : state.stage === "failed" ? "failed"
          : state.paused ? "paused" : state.stage === "pending" ? "idle" : "running";
      // This state machine is keyed by its real catalog slug, not workflow_events.
      const snapshot = workflowInteraction(binding, { workflowId: state.slug, version: revision, currentStepId: state.stage, status }, state.masterName ?? "拆书",
        { stopping: paused && executing });
      return { ...snapshot, actions: access.owned && !access.templateOnly ? snapshot.actions.map(action=>
        action.kind === "resume" || action.kind === "retry" ? {...action,modelSelection:"current" as const} : action) : [] };
    },
    async execute(ownerId, command) {
      await assertDeconstructionMutation(ownerId, command.binding.id);
      if (command.kind === "pause") {
        const paused = await runtime.pauseDeconstruction(command.binding.id);
        if (!paused) throw new GeneralAgentError("DECONSTRUCTION_NOT_RUNNING", "这本书不在拆解中，无需暂停", 409);
        return;
      }
      if (command.kind === "cancel") throw new GeneralAgentError("INTERACTION_UNAVAILABLE", "拆书任务使用暂停保留进度，不支持取消操作", 409);
      if (command.kind !== "resume" && command.kind !== "retry") throw new GeneralAgentError("INTERACTION_UNAVAILABLE", "拆书任务不使用逐步审阅，请使用当前任务操作", 409);
      const original = await store.readExternalExecutionTask(ownerId, "deconstruction", command.binding.id).catch(error => {
        if (error instanceof GeneralAgentError && error.code === "EXECUTION_CONTEXT_MISSING") return null;
        throw error;
      });
      // Omit scope expansion: runtime reuses its saved chapterNumbers and prompt
      // context. The first General receipt supplies the same workflow identity.
      const thinking = command.thinking ?? requestThinkingOverride() ?? (typeof original?.metadata.thinking === "boolean" ? original.metadata.thinking : undefined);
      const scope: ResumeScope | undefined = original || thinking !== undefined ? {
        ...(original ? { workflowId: original.externalId, promptRefs: original.metadata.promptRefs as ResumeScope["promptRefs"] } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
      } : undefined;
      const resume = () => withRequestThinkingOverride(thinking, () => runtime.resumeDeconstruction(command.binding.id, scope));
      const resumed = await (command.model ? withExecutionModel(ownerId, command.model, resume) : resume());
      if (resumed === false) throw new GeneralAgentError("DECONSTRUCTION_BUSY", "上一轮拆书尚未退出，请等待当前批次停止后继续", 409);
    },
  };
}
