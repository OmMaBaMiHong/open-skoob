import { pickSharedSynopsisTemplate } from "@skoob/core";
import { createHash } from "node:crypto";
import { tianmoBus } from "./tianmo-bus.js";
import { getTianmoSettings } from "./tianmo-settings.js";
import { adaptMaterial, loadAdaptationEvidence, type AdaptationLLM } from "./tianmo-adaptation.js";
import {
  countBrainstormCardsForDate, insertBrainstormCards, queryStrict, requirePool,
  listEvictionCandidates, markBrainstormCardsExpired, setBrainstormCardImage, invalidateAssetCache,
} from "@skoob/core/db";

export interface BrainstormAggregateTopic {
  readonly title: string;
  readonly platformCount: number;
  readonly occurrences: ReadonlyArray<{ boardId: string; boardName: string; url: string; rank: number }>;
}
export interface BrainstormBatchDeps {
  /** Compatibility for the admin route; quality candidates now read persisted all-domain snapshots. */
  readonly aggregateTopics?: (limit: number) => Promise<ReadonlyArray<BrainstormAggregateTopic>>;
  readonly buildLLM: () => Promise<AdaptationLLM>;
  readonly today?: () => Date;
  readonly onError?: (error: Error, stage: string) => void;
  readonly generateIllustration?: (input: {cardId:string;title:string;genre:string;strategyId?:string|null;synopsis?:string|null}) => Promise<string>;
}
export interface BrainstormBatchResult {
  readonly skipped:boolean; readonly created:number; readonly expired:number;
  /** 这一轮为什么没出卡 / 出了几张兜底卡——以前每种跳过都是静默的，看上去就像开关是假的。 */
  readonly reason?:string; readonly fallback?:number; readonly evaluated?:number;
}
export type BrainstormConsumerDeps = BrainstormBatchDeps;
export function todayString(now:()=>Date=()=>new Date()):string {
  return new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"}).format(now());
}
export function topicIdForTitle(title:string):string {
  return `topic-${createHash("sha256").update(title.replace(/\s+/gu,"").toLowerCase()).digest("hex").slice(0,20)}`;
}
export function invalidatePromptTemplateCache():void { invalidateAssetCache(); }
/** Kept for the shared-template admin preview; generation uses the matched strategy recipe. */
export async function pickSynopsisTemplate(_strategyId:string):Promise<string> { return pickSharedSynopsisTemplate(); }

/** 每日公共评估次数上限（默认 30 = 每次采集最多 10 次 × 3 轮），可用环境变量调整。 */
const DAILY_EVALUATION_BUDGET=Math.max(0,Number(process.env.SKOOB_BRAINSTORM_DAILY_EVALUATIONS ?? 30) || 0);

async function countPublicEvaluationsToday():Promise<number> {
  const rows=await queryStrict<{n:string}>(
    "SELECT count(*)::text AS n FROM tianmo_adaptation_run WHERE scope='public' AND created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai')",[]);
  return Number(rows[0]?.n ?? 0);
}

/** 每天至少保证的卡片数：达到 75 分门槛的不够时，从当天已评估的素材里按最高分往下补。 */
const DAILY_FLOOR=Math.max(0,Number(process.env.SKOOB_BRAINSTORM_DAILY_FLOOR ?? 3) || 0);

type AdaptResult=Awaited<ReturnType<typeof adaptMaterial>>;

/** 当天已评估、没出卡的公共素材，按最好那个方向的分数从高到低。 */
async function topScoredToday(usedKeys:ReadonlySet<string>,limit:number) {
  const rows=await queryStrict<{input:{source?:Record<string,unknown>};result:{assessments?:Array<{score?:{score?:number}}>}|null}>(
    `SELECT input,result FROM tianmo_adaptation_run
      WHERE scope='public' AND state='completed'
        AND created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai')
        AND coalesce(result->>'status','') <> 'ready'
        AND jsonb_array_length(coalesce(result->'assessments','[]'::jsonb)) > 0`,[]);
  return rows.flatMap(row=>{
    const material=row.input?.source as {id?:string;title?:string}|undefined;
    const assessments=[...(row.result?.assessments ?? [])].sort((a,b)=>(b.score?.score ?? 0)-(a.score?.score ?? 0));
    if(!material?.id || !assessments.length || usedKeys.has(material.id) || usedKeys.has(material.title ?? "")) return [];
    return [{material,best:assessments[0]!,score:assessments[0]!.score?.score ?? 0}];
  }).sort((a,b)=>b.score-a.score).filter((row,i,all)=>all.findIndex(o=>o.material.id===row.material.id)===i).slice(0,limit);
}

/** Both admin and event consumers use one publication lock, quota and reviewed pipeline. */
export async function runDailyBrainstormBatch(deps:BrainstormBatchDeps):Promise<BrainstormBatchResult> {
  const client=await requirePool().connect();
  let locked=false;
  const skip=(reason:string):BrainstormBatchResult=>{ console.log(`[brainstorm] 本轮跳过：${reason}`); return {skipped:true,created:0,expired:0,reason}; };
  try {
    const lock=await client.query<{locked:boolean}>("SELECT pg_try_advisory_lock(20260913,75) AS locked");
    locked=Boolean(lock.rows[0]?.locked);
    if(!locked) return skip("上一轮还在进行");
    const settings=await getTianmoSettings();
    if(!settings.brainstormEnabled) return skip("后台开关已关闭");
    const today=todayString(deps.today);
    const todayCount=await countBrainstormCardsForDate(today);
    const remaining=Math.max(0,settings.brainstormDailyCap-todayCount);
    if(remaining===0) return skip(`今日已出 ${todayCount} 张，达到上限 ${settings.brainstormDailyCap}`);
    // 评估预算按「调用次数」计：方案被拒时不出卡，卡片上限永远到不了，每次热榜采集都会
    // 再评估 10 条（花的是平台属主的 Key）。这里按当天已发起的公共评估数封顶。
    const evaluationBudget=Math.max(0,DAILY_EVALUATION_BUDGET-await countPublicEvaluationsToday());
    const evidence=await loadAdaptationEvidence();
    const used=await queryStrict<{topicId:string;title:string}>("SELECT topic_id AS \"topicId\",original_title AS title FROM tianmo_brainstorm_card",[]);
    const usedKeys=new Set(used.flatMap(r=>[r.topicId,r.title]));
    let created=0,newEvaluations=0,failures=0,fallback=0;
    let lastError:Error|undefined;
    const publish=async(result:AdaptResult,max:number,extra:Record<string,unknown>={}):Promise<number>=>{
      const cards=result.plans.slice(0,max).map((plan,index)=>({
        id:`bs-${result.runId}-${index}`,topicId:plan.sourceId,batchDate:today,
        originalTitle:plan.sourceTitle,originalUrl:plan.sourceUrl || null,title:plan.bookTitle,genre:plan.genre,
        synopsis:plan.synopsis,coreConflict:plan.coreConflict,protagonist:plan.protagonist,premise:plan.premise,
        fullPlan:{...plan,runId:result.runId,assessments:result.assessments,...extra},
      }));
      if(!cards.length) return 0;
      await insertBrainstormCards(today,cards);
      for(const card of cards) { usedKeys.add(card.topicId); usedKeys.add(card.originalTitle); }
      if(deps.generateIllustration) for(const [index,card] of cards.entries()) {
        void deps.generateIllustration({cardId:card.id,title:card.title,genre:card.genre,
          strategyId:result.plans[index]!.strategyId,synopsis:card.synopsis})
          .then(url=>setBrainstormCardImage(card.id,url))
          .catch((error:unknown)=>deps.onError?.(error instanceof Error?error:new Error(String(error)),"illustration"));
      }
      return cards.length;
    };

    /* ── 1. 正常评估：达到 75 分门槛的出卡 ── */
    if(evaluationBudget>0) {
      const available=evidence.materials.filter(m=>!usedKeys.has(m.id) && !usedKeys.has(m.title));
      const news=available.filter(m=>m.domain==="news").sort((a,b)=>Number(Boolean(b.summary))-Number(Boolean(a.summary)) || b.heat.value-a.heat.value);
      const fiction=available.filter(m=>m.domain==="fiction").sort((a,b)=>Number(Boolean(b.summary))-Number(Boolean(a.summary)));
      // Reserve discovery for both domains; rotations never dictate a genre or force a card.
      const candidates=Array.from({length:Math.max(news.length,fiction.length)},(_,i)=>[news[i],fiction[i]])
        .flat().filter((m):m is NonNullable<typeof m>=>Boolean(m)).slice(0,100);
      for(const material of candidates) {
        if(created>=Math.min(3,remaining) || newEvaluations>=Math.min(10,evaluationBudget)) break;
        try {
          const result=await adaptMaterial({material,evidence,scope:"public",buildLLM:deps.buildLLM,maxPlans:1});
          if(!result.cached) newEvaluations++;
          if(result.status!=="ready") continue;
          created+=await publish(result,Math.min(3,remaining)-created);
        } catch(error) {
          newEvaluations++;failures++;
          lastError=error instanceof Error?error:new Error(String(error));deps.onError?.(lastError,`material:${material.id}`);
          // Repeated provider/infrastructure failures should not fan out across the whole pool.
          if(failures>=2) break;
        }
      }
    }

    /*
     * ── 2. 兜底：当天够 75 分的不足 DAILY_FLOOR 张，按当天最高分往下取 ──
     * 用已保存的评分直接出方案（不重新评估，不耗评估预算），方案照样过文案审稿；
     * 审稿不过的不出卡，换下一个。卡片上标 fallback 与分数，前端/运营看得出来。
     */
    const floorGap=Math.min(remaining-created,DAILY_FLOOR-todayCount-created);
    if(floorGap>0) {
      const picks=await topScoredToday(usedKeys,floorGap+3);
      for(const pick of picks) {
        if(fallback>=floorGap) break;
        try {
          const result=await adaptMaterial({material:pick.material as never,evidence,scope:"public",buildLLM:deps.buildLLM,
            generationMode:"member",maxPlans:1,previousAssessments:[pick.best] as never});
          if(result.status!=="ready") continue;
          const n=await publish(result,floorGap-fallback,{fallback:true,fallbackScore:Math.round(pick.score)});
          fallback+=n;created+=n;
        } catch(error) {
          lastError=error instanceof Error?error:new Error(String(error));deps.onError?.(lastError,`fallback:${pick.material.id}`);
        }
      }
    }

    if(lastError && created===0 && failures===newEvaluations && newEvaluations>0) throw lastError;
    const evaluation=await listEvictionCandidates(Number(process.env.SKOOB_BRAINSTORM_PROTECTION_DAYS ?? 7));
    const expired=evaluation.filter(c=>c.usedCount===0 && (c.interestRate<Number(process.env.SKOOB_BRAINSTORM_INTEREST_RATE ?? .03)||c.recentClicks===0)).map(c=>c.id);
    await markBrainstormCardsExpired(expired,"lfu_low");
    const reason=created ? `出卡 ${created} 张（其中兜底 ${fallback} 张）` :
      evaluationBudget===0 && floorGap<=0 ? "今日评估预算已用完" : `评估 ${newEvaluations} 个素材，均未达到 75 分，兜底也未产出`;
    console.log(`[brainstorm] 本轮结果：${reason}；新评估 ${newEvaluations} 个，淘汰 ${expired.length} 张`);
    return {skipped:false,created,expired:expired.length,reason,fallback,evaluated:newEvaluations};
  } finally {
    try { if(locked) await client.query("SELECT pg_advisory_unlock(20260913,75)"); }
    finally { client.release(); }
  }
}
export function setupTianmoBrainstormConsumer(deps:BrainstormConsumerDeps):void {
  let running=false;
  tianmoBus.onHotboardCollected(async()=>{
    if(running) return;
    running=true;
    try { await runDailyBrainstormBatch(deps); }
    finally { running=false; }
  });
}
