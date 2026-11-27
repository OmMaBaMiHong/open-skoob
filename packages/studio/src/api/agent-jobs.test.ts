import { Hono } from 'hono';
import { it,expect,vi } from 'vitest';
import { requirePool } from '@skoob/core/db';
import { registerAgentJobs } from './agent-jobs.js';
const identity=vi.hoisted(()=>({userId:'job-owner-a'}));
vi.mock('./auth-context.js',()=>({identityOf:async()=>identity}));
it('returns a receipt before work completes, deduplicates submission, and isolates job results',async()=>{
 const pool=requirePool(); const app=new Hono(); const notify=vi.fn();
 registerAgentJobs(app,pool,notify);
 let release!:()=>void; let calls=0;
 app.post('/api/v1/agent',async(c)=>{ calls++;expect(c.req.header('Idempotency-Key')).toBe(key);expect(c.req.header('X-Skoob-Agent-Job')).toBeTruthy();await new Promise<void>(r=>{release=r;});return c.json({response:'done'}); });
 const key=crypto.randomUUID();
 const submit=()=>app.request('/api/v1/agent/jobs',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:'{"instruction":"fake"}'});
 const receipt=await submit();expect(receipt.status).toBe(202);const {jobId}=await receipt.json();
 try{
  await vi.waitFor(()=>expect(release).toBeDefined());
  expect((await (await submit()).json()).jobId).toBe(jobId);expect(calls).toBe(1);
  identity.userId='job-owner-b';expect((await app.request(`/api/v1/agent/jobs/${jobId}`)).status).toBe(404);
  identity.userId='job-owner-a'; release();
  await vi.waitFor(()=>expect(notify).toHaveBeenCalledWith('agent:job',{jobId}));
  const result=await (await app.request(`/api/v1/agent/jobs/${jobId}`)).json();expect(result).toMatchObject({status:'completed',response:{response:'done'},httpStatus:200});
 }finally{release?.();await pool.query('DELETE FROM studio_agent_jobs WHERE slug=$1',[jobId]);}
});

it('only the owner can cancel a queued receipt', async () => {
 const pool=requirePool();const app=new Hono();const notify=vi.fn();registerAgentJobs(app,pool,notify);
 const id=crypto.randomUUID();identity.userId='job-owner-a';
 await pool.query("INSERT INTO studio_agent_jobs(slug,user_id,request_key,status,expires_at) VALUES($1,$2,$3,'queued',now()+interval '2 minutes')",[id,identity.userId,id]);
 try {
  identity.userId='job-owner-b';expect(await (await app.request(`/api/v1/agent/jobs/${id}/cancel`,{method:'POST'})).json()).toEqual({cancelled:false});
  identity.userId='job-owner-a';expect(await (await app.request(`/api/v1/agent/jobs/${id}/cancel`,{method:'POST'})).json()).toEqual({cancelled:true});
  expect(await (await app.request(`/api/v1/agent/jobs/${id}`)).json()).toMatchObject({status:'completed',response:{error:{code:'AGENT_ABORTED'}}});
  expect((await pool.query("UPDATE studio_agent_jobs SET status='running' WHERE slug=$1 AND status='queued' RETURNING slug AS id",[id])).rowCount).toBe(0);
 } finally {identity.userId='job-owner-a';await pool.query('DELETE FROM studio_agent_jobs WHERE slug=$1',[id]);}
});

it.each(['user','platform'])('does not expose a %s cover receipt through the conversational job endpoint', async scope => {
 const pool=requirePool();const app=new Hono();registerAgentJobs(app,pool,vi.fn());
 const id=`cover-${crypto.randomUUID()}`;identity.userId='job-owner-a';
 const receipt={kind:'cover',scope,config:{platformOwnerId:'private-platform-owner',styles:[{artStyle:'private prompt'}]},job:{id,status:'completed',rawKey:'private/raw.png'}};
 await pool.query("INSERT INTO studio_agent_jobs(slug,user_id,request_key,status,response,http_status,expires_at) VALUES($1,$2,$1,'completed',$3,200,now())",[id,identity.userId,JSON.stringify(receipt)]);
 try {
  const result=await app.request(`/api/v1/agent/jobs/${id}`);
  expect(result.status).toBe(404);expect(await result.json()).not.toHaveProperty('response');
 } finally {await pool.query('DELETE FROM studio_agent_jobs WHERE slug=$1',[id]);}
});
it('preserves a queued cover receipt when the conversational cancellation endpoint is called', async () => {
 const pool=requirePool();const app=new Hono();const notify=vi.fn();registerAgentJobs(app,pool,notify);
 const id=`cover-${crypto.randomUUID()}`;identity.userId='job-owner-a';
 const receipt={kind:'cover',scope:'user',config:{version:7},job:{id,status:'queued'}};
 await pool.query("INSERT INTO studio_agent_jobs(slug,user_id,request_key,status,response,expires_at) VALUES($1,$2,$1,'queued',$3,now()+interval '2 minutes')",[id,identity.userId,JSON.stringify(receipt)]);
 try {
  expect(await (await app.request(`/api/v1/agent/jobs/${id}/cancel`,{method:'POST'})).json()).toEqual({cancelled:false});
  const stored=(await pool.query('SELECT status,response FROM studio_agent_jobs WHERE slug=$1',[id])).rows[0];
  expect(stored).toMatchObject({status:'queued',response:receipt});expect(notify).not.toHaveBeenCalled();
 } finally {await pool.query('DELETE FROM studio_agent_jobs WHERE slug=$1',[id]);}
});

it('maps an original running job to its canonical receipt and cancellation without dispatching another request', async () => {
 const pool=requirePool(),app=new Hono(),id=crypto.randomUUID(); identity.userId='job-owner-a';
 const ref={kind:'general-agent' as const,sessionId:'original-session',runId:'canonical-run',messageId:'original-message'};
 const cancel=vi.fn(async()=>{}),recover=vi.fn(async()=>({status:'running'}));
 registerAgentJobs(app,pool,vi.fn(),{cancel,recover});
 await pool.query("INSERT INTO studio_agent_jobs(slug,user_id,request_key,status,response,expires_at) VALUES($1,$2,$1,'running',$3,now()-interval '1 hour')",[id,identity.userId,ref]);
 try {
  identity.userId='job-owner-b';expect((await app.request(`/api/v1/agent/jobs/${id}`)).status).toBe(404);
  expect(await(await app.request(`/api/v1/agent/jobs/${id}/cancel`,{method:'POST'})).json()).toEqual({cancelled:false});expect(cancel).not.toHaveBeenCalled();
  identity.userId='job-owner-a';expect(await(await app.request(`/api/v1/agent/jobs/${id}`)).json()).toEqual({status:'running'});
  expect(recover).toHaveBeenCalledExactlyOnceWith(identity.userId,ref);
  expect(await(await app.request(`/api/v1/agent/jobs/${id}/cancel`,{method:'POST'})).json()).toEqual({cancelled:true});
  expect(cancel).toHaveBeenCalledExactlyOnceWith(identity.userId,ref);
 } finally {identity.userId='job-owner-a';await pool.query('DELETE FROM studio_agent_jobs WHERE slug=$1',[id]);}
});
