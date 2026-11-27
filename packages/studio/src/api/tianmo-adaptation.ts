import { pickSharedSynopsisTemplate } from "@skoob/core";
import { queryStrict } from "@skoob/core/db";
import { ADAPTATION_POLICY_VERSION, buildAdaptationEvidence, evidenceHash, runAdaptationPipeline, restoreMemberReviewedPlan,
  type AdaptationMaterial,type AdaptationEvidence,type AdaptationResult } from "@skoob/tianmo";
import { loadStrategies } from "./brainstorm-strategies.js";
import { claimAdaptationRun,completeAdaptationRun,failAdaptationRun,readAdaptationSnapshots,recordAdaptationProgress } from "./tianmo-adaptation-store.js";

export interface AdaptationLLM { complete:(system:string,user:string)=>Promise<string>;model?:string;provider?:string;usage?:()=>unknown }
export async function loadAdaptationEvidence():Promise<AdaptationEvidence> {
  return buildAdaptationEvidence(await readAdaptationSnapshots());
}
export function resolveAdaptationMaterial(evidence:AdaptationEvidence,source:{sourceId?:string;itemId?:string;boardId?:string;title?:string;url?:string}) {
  if(source.sourceId) return evidence.materials.find(m=>m.id===source.sourceId);
  return evidence.materials.find(m=>(m.sourceRefs ?? [{boardId:m.boardId,itemId:m.itemId,url:m.url}]).some(ref=>
    (!source.boardId || ref.boardId===source.boardId)
    && (source.url ? ref.url===source.url : source.itemId ? ref.itemId===source.itemId : m.title===source.title)));
}
export async function adaptMaterial(input:{material:AdaptationMaterial;evidence:AdaptationEvidence;scope:string;
  buildLLM:()=>Promise<AdaptationLLM>;generationMode?:"automatic"|"member";maxPlans?:number;targetMode?:"long"|"short";targetPlatform?:string;
  previousAssessments?:AdaptationResult["assessments"];
}):Promise<AdaptationResult & {runId:string;cached:boolean}> {
  const strategies=await loadStrategies();
  const synopsisTemplate=await pickSharedSynopsisTemplate();
  const runId=`adapt-${evidenceHash([ADAPTATION_POLICY_VERSION,input.scope,input.material.id,input.material.sourceHash,
    input.evidence.version,strategies,synopsisTemplate,input.targetMode ?? null,input.targetPlatform ?? null,input.maxPlans ?? 2,input.previousAssessments ?? null,input.generationMode ?? "automatic"])}`;
  const claim=await claimAdaptationRun(runId,input.scope,{source:input.material,contextVersion:input.evidence.version,
    strategies,synopsisTemplate,generationMode:input.generationMode,targetMode:input.targetMode,targetPlatform:input.targetPlatform},ADAPTATION_POLICY_VERSION);
  if(claim.kind==="cached") {
    if(input.generationMode==="member" && input.maxPlans!==0 && claim.result.status==="review_failed") {
      const saved=(await queryStrict<{trace:Array<{stage:string;data?:unknown}>}>(
        "SELECT trace FROM tianmo_adaptation_run WHERE slug=$1 AND scope=$2 AND state='completed'",[runId,input.scope]))[0];
      return {...restoreMemberReviewedPlan(claim.result,saved?.trace ?? [],input.material,strategies),runId,cached:true};
    }
    return {...claim.result,runId,cached:true};
  }
  if(claim.kind==="busy") throw new Error("ADAPTATION_RUNNING：相同素材正在评估，请稍后查看结果");
  if(claim.kind==="exhausted") throw new Error("ADAPTATION_RETRY_LIMIT：连续调用失败已达3次，请先检查模型连接或更新资料");
  const started=Date.now();
  try {
    // Title-only captures and disabled strategies can be resolved without model credentials.
    const llm:AdaptationLLM= (input.material.summary.trim() || input.generationMode==="member") && strategies.length ? await input.buildLLM()
      : {complete:async()=>{throw new Error("无需模型的资料检查不应调用生成");}};
    const history=(await queryStrict<{trace:Array<{stage:string;data?:{requestHash?:string;response?:string;assessments?:AdaptationResult["assessments"]}}> }>(
      "SELECT trace FROM tianmo_adaptation_run WHERE slug=$1 AND lease_token=$2 AND state='running'",[runId,claim.token]))[0]?.trace ?? [];
    const responses=new Map(history.flatMap(entry=>entry.data?.requestHash && typeof entry.data.response==="string"
      ? [[entry.data.requestHash,entry.data.response] as const] : []));
    const previousAssessments=history.find(entry=>entry.stage==="scored")?.data?.assessments ?? input.previousAssessments;
    let pendingResponse:{requestHash:string;response:string}|undefined;
    const recentIdeas=await queryStrict<{title:string;synopsis:string|null}>(
      "SELECT title,synopsis FROM tianmo_brainstorm_card ORDER BY created_at DESC LIMIT 30",[]);
    const result=await runAdaptationPipeline({material:input.material,evidence:input.evidence,strategies,synopsisTemplate,
      generationMode:input.generationMode,maxPlans:input.maxPlans,targetMode:input.targetMode,targetPlatform:input.targetPlatform,recentIdeas,previousAssessments,
      complete:async(system,user)=>{
        // The run key already binds source, strategy and market revisions. Within that run,
        // freshness timestamps must not invalidate acknowledged drafts or approved scores.
        const context=JSON.parse(user) as {direction?:unknown;plan?:unknown;correction?:unknown};
        const requestHash=evidenceHash([system,input.material.id,context.direction,context.plan,context.correction]);
        const saved=responses.get(requestHash);
        if(saved!==undefined) return saved;
        // Renew before a potentially long provider call, and persist ownership after each stage.
        await recordAdaptationProgress(runId,claim.token,"calling",{model:llm.model,provider:llm.provider});
        const response=await llm.complete(system,user);
        pendingResponse={requestHash,response};
        return response;
      },onProgress:async(stage,data)=>{
        // Only a stage acknowledged by the pipeline is replayable. Invalid assessments are retried.
        const response=pendingResponse;pendingResponse=undefined;
        if(stage==="invalid_output") {await recordAdaptationProgress(runId,claim.token,stage,data);return;}
        await recordAdaptationProgress(runId,claim.token,stage,response?{payload:data,...response}:data);
        if(response) responses.set(response.requestHash,response.response);
      }});
    await recordAdaptationProgress(runId,claim.token,"usage",{model:llm.model,provider:llm.provider,usage:llm.usage?.(),elapsedMs:Date.now()-started});
    await completeAdaptationRun(runId,claim.token,result);
    return {...result,runId,cached:false};
  } catch(error) { await failAdaptationRun(runId,claim.token,error);throw error; }
}

/** Public material only; never drafts a paid plan or reads a private user's run. */
export async function assessMaterial(input:{material:AdaptationMaterial;evidence:AdaptationEvidence;buildLLM:()=>Promise<AdaptationLLM>}) {
  return adaptMaterial({...input,scope:"public:assessment",generationMode:"member",maxPlans:0});
}
