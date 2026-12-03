import { withRequestThinkingOverride, requestThinkingOverride } from "@skoob/core";
import { AgentInteractionSnapshotSchema,
  type AgentInteractionBinding, type AgentInteractionCommand, type AgentInteractionSnapshot } from "@skoob/core/general-agent";
import { GeneralAgentError } from "@skoob/core/db";

/** Domain commands retain their original permissions, queues, review hooks and side effects. */
export interface AgentInteractionPort {
  read(ownerId: string, binding: AgentInteractionBinding): Promise<AgentInteractionSnapshot>;
  execute(ownerId: string, command: AgentInteractionCommand): Promise<AgentInteractionSnapshot | void>;
}
export type AgentInteractionPorts = Partial<Record<AgentInteractionBinding["kind"], AgentInteractionPort>>;

function portFor(ports: AgentInteractionPorts | undefined, binding: AgentInteractionBinding): AgentInteractionPort {
  const port = ports?.[binding.kind];
  if (!port) throw new GeneralAgentError("INTERACTION_UNAVAILABLE", "当前工作台交互暂不可用，请稍后重试", 503);
  return port;
}

function validateSnapshot(value: AgentInteractionSnapshot, binding: AgentInteractionBinding): AgentInteractionSnapshot {
  const snapshot = AgentInteractionSnapshotSchema.parse(value);
  if (snapshot.binding.kind !== binding.kind || snapshot.binding.id !== binding.id) {
    throw new GeneralAgentError("INTERACTION_UNAVAILABLE", "工作台状态与当前作品不一致，请刷新后重试", 503);
  }
  return snapshot;
}

export async function readAgentInteraction(ports: AgentInteractionPorts | undefined, ownerId: string, binding: AgentInteractionBinding): Promise<AgentInteractionSnapshot> {
  return validateSnapshot(await portFor(ports, binding).read(ownerId, binding), binding);
}

/** Bind the resource; domain commands keep their original control/review concurrency rules. */
export async function executeAgentInteraction(ports: AgentInteractionPorts | undefined, ownerId: string, command: AgentInteractionCommand): Promise<AgentInteractionSnapshot> {
  const current = await readAgentInteraction(ports, ownerId, command.binding), target = current.target;
  // Progress changes must never block pause/resume. Reviews pass their original
  // version/step through to the domain CAS; the action list is a UI projection.
  if (target && target.workflowId !== command.target.workflowId) {
    throw new GeneralAgentError("INTERACTION_CONFLICT", "任务进度已变化，请刷新后重试，已有内容保留", 409);
  }
  const accepted = await withRequestThinkingOverride(command.thinking ?? requestThinkingOverride(),
    () => portFor(ports, command.binding).execute(ownerId, command));
  // Workflow controls already return the committed version. Reading again can
  // fail after the command starts or observe a different transition.
  return accepted ? validateSnapshot(accepted, command.binding) : readAgentInteraction(ports, ownerId, command.binding);
}
