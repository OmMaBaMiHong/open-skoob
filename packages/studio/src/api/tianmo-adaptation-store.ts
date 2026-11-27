import { randomUUID } from "node:crypto";
import { queryStrict } from "@skoob/core/db";
import type { AdaptationResult, AdaptationSnapshot } from "@skoob/tianmo";

export async function readAdaptationSnapshots():Promise<AdaptationSnapshot[]> {
  return queryStrict<AdaptationSnapshot>(`SELECT board_id AS "boardId", captured_at::text AS "capturedAt",status,domain,items
    FROM hotboard_snapshot WHERE captured_at >= now()-interval '14 days' AND status='success'
    ORDER BY captured_at DESC`,[]);
}
export async function claimAdaptationRun(id:string,scope:string,input:unknown,version:string):Promise<
  {kind:"claimed";token:string}|{kind:"cached";result:AdaptationResult}|{kind:"busy"}|{kind:"exhausted"}
> {
  const token=randomUUID();
  const rows=await queryStrict<{id:string}>(`INSERT INTO tianmo_adaptation_run
    (slug,scope,policy_version,input,state,lease_token,lease_until) VALUES ($1,$2,$3,$4::jsonb,'running',$5,now()+interval '15 minutes')
    ON CONFLICT(slug) DO UPDATE SET state='running',lease_token=EXCLUDED.lease_token,
      lease_until=EXCLUDED.lease_until,attempts=tianmo_adaptation_run.attempts+1,error=NULL,updated_at=now()
    WHERE tianmo_adaptation_run.scope=EXCLUDED.scope AND tianmo_adaptation_run.state<>'completed'
      AND tianmo_adaptation_run.attempts<3
      AND (tianmo_adaptation_run.state='failed' OR tianmo_adaptation_run.lease_until<now())
    RETURNING slug AS id`,[id,scope,version,JSON.stringify(input),token]);
  if(rows.length) return {kind:"claimed",token};
  const existing=(await queryStrict<{state:string;result:AdaptationResult|null;attempts:number;leaseExpired:boolean}>(
    'SELECT state,result,attempts,lease_until<now() AS "leaseExpired" FROM tianmo_adaptation_run WHERE slug=$1 AND scope=$2',[id,scope]))[0];
  if(existing?.state==="completed" && existing.result) return {kind:"cached",result:existing.result};
  return {kind:existing && (existing.state==="failed" || existing.leaseExpired) && existing.attempts>=3?"exhausted":"busy"};
}
export async function recordAdaptationProgress(id:string,token:string,stage:string,data:unknown):Promise<void> {
  const rows=await queryStrict<{id:string}>(`UPDATE tianmo_adaptation_run SET stage=$3,
    trace=trace||jsonb_build_array(jsonb_build_object('stage',$3::text,'data',$4::jsonb,'at',now())),
    lease_until=now()+interval '15 minutes',updated_at=now()
    WHERE slug=$1 AND lease_token=$2 AND state='running' RETURNING slug AS id`,[id,token,stage,JSON.stringify(data)]);
  if(!rows.length) throw new Error("评估任务所有权已变化，请读取当前任务结果");
}
export async function completeAdaptationRun(id:string,token:string,result:AdaptationResult):Promise<void> {
  const rows=await queryStrict<{id:string}>(`UPDATE tianmo_adaptation_run SET state='completed',stage='completed',result=$3::jsonb,updated_at=now()
    WHERE slug=$1 AND lease_token=$2 AND state='running' RETURNING slug AS id`,[id,token,JSON.stringify(result)]);
  if(!rows.length) throw new Error("评估任务所有权已变化，不能保存旧结果");
}
export async function failAdaptationRun(id:string,token:string,error:unknown):Promise<void> {
  await queryStrict(`UPDATE tianmo_adaptation_run SET state='failed',error=$3,updated_at=now()
    WHERE slug=$1 AND lease_token=$2 AND state='running'`,[id,token,error instanceof Error?error.message:String(error)]);
}
