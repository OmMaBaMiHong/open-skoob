import {creationStepLabel,hasPendingStepEffects,type WorkflowSnapshot} from '@skoob/core';
import {workflowInteraction,type AgentInteractionBinding,type AgentInteractionCommand,type AgentInteractionSnapshot} from '@skoob/core/general-agent';
import type {CreationLoopControls} from './creation-loop-routes.js';

function pendingReview(workflow:WorkflowSnapshot|null):workflow is WorkflowSnapshot {
  if(workflow?.status!=='awaiting_review') return false;
  const step=workflow.steps.find(value=>value.id===workflow.currentStepId);
  return step?.status==='awaiting_review'&&hasPendingStepEffects(step.output);
}

/** Existing review actions remain available while saved chapter effects need synchronization. */
export function withCreationPendingEffectsAction(interaction:AgentInteractionSnapshot,workflow:WorkflowSnapshot|null):AgentInteractionSnapshot {
  if(!pendingReview(workflow)||interaction.actions.some(action=>action.kind==='retry')) return interaction;
  return {...interaction,actions:[...interaction.actions,{kind:'retry',label:'重试同步',modelSelection:'current' as const}]};
}

export function projectBookInteraction(binding: AgentInteractionBinding, snapshot: WorkflowSnapshot | null): AgentInteractionSnapshot {
  const step = snapshot?.steps.find(step => step.id === snapshot.currentStepId);
  const interaction = workflowInteraction(binding, snapshot, step ? creationStepLabel(step.type) : "");
  const actions = interaction.actions.map(action => action.kind === "pause" || action.kind === "cancel"
    ? action : { ...action, modelSelection: "current" as const });
  return withCreationPendingEffectsAction({ ...interaction, actions }, snapshot);
}

/** Resume the same generation through its original controls; paid domain stages recover locally. */
export async function retryCreationPendingEffects(input:{
  command:AgentInteractionCommand;
  workflow:WorkflowSnapshot|null;
  controls:Pick<CreationLoopControls,'pause'|'resume'>;
}):Promise<WorkflowSnapshot|undefined> {
  const {command,workflow,controls}=input;
  if(command.kind!=='retry'||!pendingReview(workflow)||workflow.workflowId!==command.target.workflowId
    ||workflow.currentStepId!==command.target.stepId) return undefined;
  await controls.pause(command.binding.id,workflow.workflowId);
  return controls.resume(command.binding.id,workflow.workflowId,false,command.target.stepId ?? undefined);
}
