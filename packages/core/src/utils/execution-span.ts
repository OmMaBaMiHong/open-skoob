import { currentLlmCallScope } from '../llm/call-log.js';

/** Runtime observations share the existing call scope; reporting cannot change execution. */
export function recordExecutionSpan(phase:string,startedAt:number,details:Readonly<Record<string,string|number|boolean|undefined>>={},status='succeeded'):void {
  const scope=currentLlmCallScope();
  try {console.info('[creation-span]',JSON.stringify({...scope,...details,
    executionId:scope.workflowId&&scope.stepId?`${scope.workflowId}:${scope.stepId}:${scope.attempt??0}`:undefined,
    phase,status,durationMs:Math.round((performance.now()-startedAt)*1000)/1000}));} catch { /* Observations never block paid work. */ }
}
export async function observeExecutionSpan<T>(phase:string,details:Readonly<Record<string,string|number|boolean|undefined>>,run:()=>Promise<T>):Promise<T> {
  const startedAt=performance.now();let status='succeeded';
  try {return await run();} catch(error) {status=error instanceof Error&&error.name==='AbortError'?'cancelled':'failed';throw error;}
  finally {recordExecutionSpan(phase,startedAt,details,status);}
}
