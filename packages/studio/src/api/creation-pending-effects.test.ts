import {expect,it,vi} from 'vitest';
import {workflowInteraction,type AgentInteractionCommand} from '@skoob/core/general-agent';
import type {WorkflowSnapshot} from '@skoob/core';
import {withCreationPendingEffectsAction,retryCreationPendingEffects} from './creation-pending-effects.js';

const binding={kind:'book' as const,id:'book'};
function workflow(output:Record<string,unknown>={agentSync:{ok:false,error:'缺少档案字段'}}):WorkflowSnapshot {
  return {workflowId:'loop',mode:'write',createdAt:'2026-10-22T00:00:00.000Z',version:4,status:'awaiting_review',currentStepId:'chapter_write-1',steps:[{
    id:'chapter_write-1',type:'chapter_write',version:1,status:'awaiting_review',attempt:1,fingerprint:null,sourceDigest:null,
    artifacts:[],output,error:null,reviewFeedback:null,usage:{tokens:0,costUsd:0},
  }]};
}
function command(overrides:Partial<AgentInteractionCommand>={}):AgentInteractionCommand {
  return {requestId:'retry',binding,kind:'retry',target:{workflowId:'loop',stepId:'chapter_write-1',version:4},thinking:false,model:{service:'selected',model:'selected-model'},...overrides};
}
function controls() {
  return {pause:vi.fn(async()=>({...workflow(),status:'paused' as const})),resume:vi.fn(async()=>({...workflow(),status:'running' as const}))};
}

it.each([{agentSync:{ok:false}},{pendingEffects:true}])('adds a profile retry beside confirm and reject for incomplete saved prose: %j',output=>{
  const saved=workflow(output),original=workflowInteraction(binding,saved,'正文');
  const projected=withCreationPendingEffectsAction(original,saved);
  expect(projected.actions).toEqual([...original.actions,{kind:'retry',label:'重试同步'}]);
  expect(projected.target).toEqual(original.target);
  expect(projected.status).toBe('awaiting_review');
  expect(original.actions.map(action=>action.kind)).toEqual(['confirm','reject']);
  expect(withCreationPendingEffectsAction(projected,saved)).toEqual(projected);
});

it.each(['running','paused','failed','succeeded'] as const)('keeps the existing %s action projection',status=>{
  const saved={...workflow(),status},original=workflowInteraction(binding,saved,'正文');
  expect(withCreationPendingEffectsAction(original,saved)).toBe(original);
});

it('leaves completed effects and an absent workflow untouched',()=>{
  const saved=workflow({agentSync:{ok:true}}),original=workflowInteraction(binding,saved,'正文');
  expect(withCreationPendingEffectsAction(original,saved)).toBe(original);
  expect(withCreationPendingEffectsAction(original,null)).toBe(original);
});

it('retries only the current pending effects through the existing pause and resume without changing the command',async()=>{
  const saved=workflow(),calls=controls(),input=command(),before=structuredClone(input);
  const result=await retryCreationPendingEffects({command:input,workflow:saved,controls:calls});
  expect(result?.status).toBe('running');
  expect(calls.pause).toHaveBeenCalledExactlyOnceWith('book','loop');
  expect(calls.resume).toHaveBeenCalledExactlyOnceWith('book','loop',false,'chapter_write-1');
  expect(calls.pause.mock.invocationCallOrder[0]).toBeLessThan(calls.resume.mock.invocationCallOrder[0]!);
  expect(input).toEqual(before);
});

it.each([
  {kind:'confirm' as const},
  {kind:'reject' as const},
  {target:{workflowId:'another-loop',stepId:'chapter_write-1',version:4}},
  {target:{workflowId:'loop',stepId:'chapter_write-2',version:4}},
])('does not intercept other commands or a different review target: %j',async overrides=>{
  const calls=controls();
  expect(await retryCreationPendingEffects({command:command(overrides),workflow:workflow(),controls:calls})).toBeUndefined();
  expect(calls.pause).not.toHaveBeenCalled();expect(calls.resume).not.toHaveBeenCalled();
});

it.each([{status:'failed' as const},{steps:[{...workflow().steps[0]!,output:{agentSync:{ok:true}}}]}])('keeps ordinary retries on their original path: %j',async patch=>{
  const calls=controls();
  expect(await retryCreationPendingEffects({command:command(),workflow:{...workflow(),...patch},controls:calls})).toBeUndefined();
  expect(calls.pause).not.toHaveBeenCalled();expect(calls.resume).not.toHaveBeenCalled();
});

it('surfaces an existing control failure and does not resume after a failed pause',async()=>{
  const calls=controls(),failure=new Error('storage unavailable');calls.pause.mockRejectedValueOnce(failure);
  await expect(retryCreationPendingEffects({command:command(),workflow:workflow(),controls:calls})).rejects.toBe(failure);
  expect(calls.resume).not.toHaveBeenCalled();
});
