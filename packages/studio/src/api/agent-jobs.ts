import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import type { DatabasePool } from '@skoob/core/db';
import { identityOf } from './auth-context.js';
import { backgroundQueue } from './background-queue.js';
import type { CanonicalLegacyJob } from './general-agent/legacy-session.js';

/** Durable receipts. Interrupted conversational tool calls require explicit retry. */
export function registerAgentJobs(app: Hono, pool: DatabasePool, notify: (event: string, data: unknown) => void, canonical?: {
  cancel: (ownerId: string, ref: CanonicalLegacyJob) => Promise<void>;
  recover: (ownerId: string, ref: CanonicalLegacyJob) => Promise<unknown>;
}): void {
  app.post('/api/v1/agent/jobs', async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { message: '请先登录' } }, 401);
    const body = await c.req.json<Record<string, unknown>>();
    const key = c.req.header('Idempotency-Key') || randomUUID();
    const id = randomUUID();
    const inserted = await pool.query(
      `INSERT INTO studio_agent_jobs (slug, user_id, request_key, status, expires_at)
       VALUES ($1,$2,$3,'queued',now()+interval '2 minutes')
       ON CONFLICT(user_id,request_key) DO NOTHING RETURNING slug AS id`, [id,userId,key]);
    if (!inserted.rowCount) {
      const existing = await pool.query('SELECT slug AS id FROM studio_agent_jobs WHERE user_id=$1 AND request_key=$2',[userId,key]);
      return c.json({ jobId: existing.rows[0].id }, 202);
    }
    const headers = new Headers({ 'Content-Type': 'application/json' });
    headers.set('Idempotency-Key', key);
    headers.set('X-Skoob-Agent-Job', id);
    for (const name of ['authorization','x-skoob-user','x-skoob-visitor']) {
      const value = c.req.header(name); if (value) headers.set(name,value);
    }
    // Keep credentials only in this task's memory; never store them in the job row.
    let updating = false;
    const heartbeat = setInterval(() => {
      if (updating) return;
      updating = true;
      void pool.query("UPDATE studio_agent_jobs SET expires_at=now()+interval '2 minutes' WHERE slug=$1 AND status IN ('queued','running')",[id])
        .catch(() => undefined).finally(() => { updating = false; });
    }, 30_000);
    heartbeat.unref?.();
    void backgroundQueue.run(async () => {
      const claimed = await pool.query("UPDATE studio_agent_jobs SET status='running' WHERE slug=$1 AND status='queued' RETURNING slug AS id",[id]);
      if (!claimed.rowCount) return;
      const response = await app.request('/api/v1/agent', { method:'POST', headers, body:JSON.stringify(body) });
      const result = await response.json();
      await pool.query("UPDATE studio_agent_jobs SET status='completed', response=$2, http_status=$3 WHERE slug=$1",[id,result,response.status]);
    }).catch(async (error: unknown) => {
      await pool.query("UPDATE studio_agent_jobs SET status='completed',response=$2,http_status=503 WHERE slug=$1",[id,{error:{message:error instanceof Error?error.message:String(error)}}]).catch(() => undefined);
    }).finally(() => { clearInterval(heartbeat); notify("agent:job", { jobId:id }); });
    return c.json({ jobId:id },202);
  });
  app.post('/api/v1/agent/jobs/:id/cancel', async c => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { message: '请先登录' } }, 401);
    const id = c.req.param('id');
    const active = (await pool.query("SELECT response FROM studio_agent_jobs WHERE slug=$1 AND user_id=$2 AND status='running' AND response->>'kind'='general-agent'", [id, userId])).rows[0];
    if (active && canonical) {
      await canonical.cancel(userId, active.response);
      notify('agent:job', { jobId: id });
      return c.json({ cancelled: true });
    }
    const result = await pool.query("UPDATE studio_agent_jobs SET status='completed', response=$3, http_status=409 WHERE slug=$1 AND user_id=$2 AND status='queued' AND COALESCE(response->>'kind','') <> 'cover' RETURNING slug AS id", [id, userId, { error: { code: 'AGENT_ABORTED', message: '已停止排队中的聊天请求' } }]);
    if (result.rowCount) notify('agent:job', { jobId: id });
    return c.json({ cancelled: Boolean(result.rowCount) });
  });
  app.get('/api/v1/agent/jobs/:id', async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error:{message:'请先登录'} },401);
    const result = await pool.query("SELECT status,response,http_status,expires_at < now() AS expired FROM studio_agent_jobs WHERE slug=$1 AND user_id=$2 AND COALESCE(response->>'kind','') <> 'cover'",[c.req.param('id'),userId]);
    const row = result.rows[0];
    if (!row) return c.json({ error:{message:'任务不存在'} },404);
    if (row.status !== 'completed' && row.response?.kind === 'general-agent' && canonical) {
      return c.json(await canonical.recover(userId, row.response));
    }
    if (row.status !== 'completed' && row.expired) return c.json({ status:'interrupted', error:'服务中断，已保存的创作记录保留。请查看进度后再决定重试。' });
    return c.json({ status:row.status, response:row.response, httpStatus:row.http_status });
  });
}
