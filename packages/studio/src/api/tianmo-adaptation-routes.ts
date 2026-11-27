import type { Hono } from "hono";
import { z } from "zod";
import { loadStrategies } from "./brainstorm-strategies.js";
import { requireFeature,identityOf } from "./auth-context.js";
import { ADAPTATION_WEIGHTS,evidenceHash } from "@skoob/tianmo";
import { loadAdaptationEvidence,resolveAdaptationMaterial,adaptMaterial,assessMaterial,type AdaptationLLM } from "./tianmo-adaptation.js";
const requestSchema=z.object({title:z.string().trim().max(1000).optional(),sourceId:z.string().optional(),itemId:z.string().optional(),
  directionId:z.string().trim().max(100).optional(),boardId:z.string().optional(),url:z.string().optional(),domain:z.enum(["news","fiction"]).optional(),
  targetMode:z.enum(["long","short"]).optional(),targetPlatform:z.string().trim().min(1).max(80).optional(),
}).refine(r=>Boolean(r.sourceId||r.itemId||r.url||r.title),"需要采集来源条目");
export function registerAdaptationRoutes(app:Hono,deps:{buildLLM:(signal:AbortSignal)=>Promise<AdaptationLLM>}):void {
  app.post("/api/v1/tianmo/inspiration/assessment",async c=>{
    const access=await requireFeature(c,"hotnews.adapt");if(access) return access;
    const parsed=requestSchema.safeParse(await c.req.json().catch(()=>null));
    if(!parsed.success) return c.json({error:{code:"INVALID_INPUT",message:"需要有效的采集来源条目"}},400);
    const evidence=await loadAdaptationEvidence();
    const material=resolveAdaptationMaterial(evidence,parsed.data);
    if(!material) return c.json({status:"needs_material",reason:"未找到当前采集条目，请刷新榜单。",source:null,weights:ADAPTATION_WEIGHTS,directions:[]});
    const snapshot=evidence.snapshots.find(s=>s.boardId===material.boardId);
    const index=snapshot?.items.findIndex(i=>i.id===material.itemId) ?? -1;
    const item=index>=0?snapshot?.items[index]:undefined;
    const source={id:material.id,title:material.title,summary:material.summary,url:material.url,domain:material.domain,
      boardId:material.boardId,capturedAt:material.capturedAt,rank:index>=0?index+1:null,sourceCount:material.sourceIds.length,
      heat:typeof item?.heat==="number"?item.heat:null,heatLabel:typeof item?.heatLabel==="string"?item.heatLabel:null,
      rating:typeof material.meta.rating==="number"?material.meta.rating:null,
      metrics:Object.fromEntries(Object.entries(material.meta).filter(([k,v])=>["author","category","tags","status","wordCount","metricLabel","update","ratingCount"].includes(k) && ["string","number"].includes(typeof v))),
      heatScore:material.domain==="news"?material.heat:null,
      marketScore:evidence.books.find(b=>b.id===material.id)?.score ?? null};
    try {
      const result=await assessMaterial({material,evidence,buildLLM:()=>deps.buildLLM(c.req.raw.signal)});
      const strategies=await loadStrategies();
      // Deliberate public DTO: no pitch, drafts, rubric text, references, or generated plan fields.
      return c.json({status:result.status,reason:result.reason,source,weights:ADAPTATION_WEIGHTS,
        directions:result.assessments.map(a=>({id:evidenceHash(a.direction),strategyLabel:strategies.find(s=>s.id===a.direction.strategyId)?.label ?? a.direction.category,category:a.direction.category,platform:a.direction.platform,mode:a.direction.mode,
          score:a.score,reason:`${(a.direction.rubric?.conflict?.grade ?? 0)>=3?"素材有明确冲突；":"故事冲突仍需加强；"}${(a.direction.rubric?.agency?.grade ?? 0)>=3?"人物有主动选择的空间；":"人物行动基础仍需完善；"}${(a.direction.rubric?.mapping?.grade ?? 0)>=3?"与该题材写法相符；":"题材与写法匹配仍需调整；"}${a.score.decision==="eligible"?"达到自动推荐标准":a.score.decision==="needs_material"?"仍需补充证据":"暂未达到自动推荐标准"}。`}))});
    } catch(error) {
      const message=error instanceof Error?error.message:String(error);
      return c.json({status:"unavailable",reason:message.startsWith("ADAPTATION_RUNNING")?"选题评估正在进行，请稍后重新查看。":"选题评估暂未完成，原始指标仍可查看，请稍后重试。",source,weights:ADAPTATION_WEIGHTS,directions:[]});
    }
  });
  app.post("/api/v1/tianmo/inspiration/plan",async c=>{
    const access=await requireFeature(c,"hotnews.adapt");if(access) return access;
    const parsed=requestSchema.safeParse(await c.req.json().catch(()=>null));
    if(!parsed.success) return c.json({error:{code:"INVALID_INPUT",message:parsed.error.message}},400);
    const identity=await identityOf(c);if(!identity.userId) return c.json({error:{code:"LOGIN_REQUIRED",message:"请先登录"}},401);
    try {
      const evidence=await loadAdaptationEvidence();
      const material=resolveAdaptationMaterial(evidence,parsed.data);
      if(!material) return c.json({status:"needs_material",reason:"未找到当前采集条目，请刷新榜单后重试。",plans:[],assessments:[],genre:[],coreConflict:"",protagonist:"",premise:"",entityRisks:[],sourceTitle:parsed.data.title ?? ""});
      const customTarget=!parsed.data.directionId && (parsed.data.targetMode || parsed.data.targetPlatform);
      const assessment=customTarget?null:await assessMaterial({material,evidence,buildLLM:()=>deps.buildLLM(c.req.raw.signal)});
      const selected=parsed.data.directionId?assessment?.assessments.find(a=>evidenceHash(a.direction)===parsed.data.directionId):assessment?.assessments[0];
      if(parsed.data.directionId && !selected) return c.json({error:{code:"DIRECTION_CHANGED",message:"素材评估方向已更新，请重新打开预览。"}},409);
      const result=await adaptMaterial({material,evidence,generationMode:"member",maxPlans:1,scope:`user:${identity.userId}`,buildLLM:()=>deps.buildLLM(c.req.raw.signal),
        targetMode:customTarget?parsed.data.targetMode:undefined,targetPlatform:customTarget?parsed.data.targetPlatform:undefined,previousAssessments:selected?[selected]:undefined});
      const first=result.plans[0];
      return c.json({...result,...(first ?? {}),status:result.status,reason:result.reason,
        genre:first?[first.genre]:[],coreConflict:first?.coreConflict ?? "",protagonist:first?.protagonist ?? "",premise:first?.premise ?? "",
        entityRisks:[],sourceTitle:material.title});
    } catch(error) {
      const message=error instanceof Error?error.message:String(error);
      const code=message.startsWith("ADAPTATION_RUNNING")?"ADAPTATION_RUNNING":message.startsWith("ADAPTATION_RETRY_LIMIT")?"ADAPTATION_RETRY_LIMIT":"ADAPTATION_ERROR";
      return c.json({error:{code,message}},code==="ADAPTATION_RUNNING"?409:code==="ADAPTATION_RETRY_LIMIT"?429:500);
    }
  });
}
