import { randomUUID } from "node:crypto";
import { coverUrl, putCoverRevision, queryStrict, readCoverObject, requirePool } from "@skoob/core/db";
import { backgroundQueue } from "./background-queue.js";
import { runAsUser } from "./auth-context.js";
import { generateConfiguredCover } from "./cover-generation.js";
import type { CoverConfig, CoverStyle } from "./cover-strategies.js";

export interface CoverInput {
  bookId?: string; cardId?: string; title: string; genre: string; synopsis?: string;
  prompt?: string; styleId?: string; boundStyleId?: string; typography?: CoverStyle["typography"]; author?: string;
}
export interface CoverJob {
  id: string;
  status: "queued" | "planning" | "generating" | "composing" | "completed" | "failed" | "uncertain";
  input: CoverInput; createdAt: string; error?: string;
  styleId?: string; styleName?: string; configVersion: number;
  textModel?: string; imageModel?: string; rawKey?: string; imageKey?: string;
  typography?: CoverStyle["typography"]; prompt?: string; brief?: unknown;
  /** 图生图换皮产物：底图自带书名排版，不能再走重新排版/重排字。 */
  restyle?: boolean;
}
interface Receipt { kind: "cover"; scope: "user" | "platform"; job: CoverJob; config: CoverConfig }
type JobRow = { response: Receipt; expired: boolean; status: string };

/** Reuse durable job receipts. A worker loss is uncertain, never an automatic paid retry. */
export async function readCoverJob(ownerId: string, id: string, scope: Receipt["scope"]): Promise<CoverJob | null> {
  const rows = await queryStrict<JobRow>(
    `SELECT response, status, expires_at < now() AS expired FROM studio_agent_jobs
     WHERE slug=$1 AND user_id=$2 AND response->>'kind'='cover' AND response->>'scope'=$3`, [id, ownerId, scope]);
  const row = rows[0];
  if (!row) return null;
  if (row.status !== "completed" && row.expired) return { ...row.response.job, status: "uncertain", error: "任务连接已中断，生成结果待核实；未自动重新计费。" };
  return row.response.job;
}

export async function listCoverJobs(ownerId: string, scope: Receipt["scope"], bookId?: string): Promise<CoverJob[]> {
  const rows = await queryStrict<{ id: string }>(
    `SELECT slug AS id FROM studio_agent_jobs WHERE user_id=$1 AND response->>'kind'='cover'
     AND response->>'scope'=$2 AND ($3::text IS NULL OR response->'job'->'input'->>'bookId'=$3)
     ORDER BY created_at DESC LIMIT 60`, [ownerId, scope, bookId ?? null]);
  const jobs = await Promise.all(rows.map(row => readCoverJob(ownerId, row.id, scope)));
  return jobs.filter((job): job is CoverJob => job !== null);
}

export async function publicCoverJob(job: CoverJob) {
  const { rawKey, imageKey, brief: _brief, prompt: _prompt, ...safe } = job;
  return { ...safe, url: imageKey ? await coverUrl(imageKey) : null, rawUrl: rawKey ? await coverUrl(rawKey) : null };
}


export async function findCoverJobByKey(ownerId: string, key: string, scope: Receipt["scope"]): Promise<CoverJob | null> {
  const rows = await queryStrict<{ id: string }>("SELECT slug AS id FROM studio_agent_jobs WHERE user_id=$1 AND request_key=$2", [ownerId, `cover:${scope}:${key}`]);
  return rows[0] ? readCoverJob(ownerId, rows[0].id, scope) : null;
}

async function writeJob(id: string, ownerId: string, job: CoverJob): Promise<void> {
  const terminal = ["completed", "failed", "uncertain"].includes(job.status);
  await queryStrict(
    `UPDATE studio_agent_jobs SET response=jsonb_set(response,'{job}',$3::jsonb),status=$4,http_status=$5
     WHERE slug=$1 AND user_id=$2 AND response->>'kind'='cover'`,
    [id, ownerId, JSON.stringify(job), terminal ? "completed" : "running", job.status === "completed" ? 200 : terminal ? 500 : null]);
}

export async function createCoverJob(options: {
  root: string; ownerId: string; input: CoverInput; config: CoverConfig; key: string;
  platform?: boolean;
  generate?: typeof generateConfiguredCover;
}): Promise<CoverJob> {
  options = { ...options, config: structuredClone(options.config), input: structuredClone(options.input) };
  const scope = options.platform ? "platform" : "user";
  const job: CoverJob = { id: `cover-${randomUUID()}`, status: "queued", input: options.input,
    configVersion: options.config.version, createdAt: new Date().toISOString() };
  const response: Receipt = { kind: "cover", scope, job, config: options.config };
  const key = `cover:${scope}:${options.key}`;
  const inserted = await queryStrict<{ id: string }>(
    `INSERT INTO studio_agent_jobs(slug,user_id,request_key,status,response,expires_at)
     VALUES($1,$2,$3,'queued',$4,now()+interval '2 minutes')
     ON CONFLICT(user_id,request_key) DO NOTHING RETURNING slug AS id`, [job.id, options.ownerId, key, JSON.stringify(response)]);
  if (!inserted.length) {
    const existing = await queryStrict<{ id: string }>("SELECT slug AS id FROM studio_agent_jobs WHERE user_id=$1 AND request_key=$2", [options.ownerId, key]);
    const prior = await readCoverJob(options.ownerId, existing[0]!.id, scope);
    if (!prior) throw new Error("封面任务记录无法读取");
    return prior;
  }
  const heartbeat = setInterval(() => {
    void queryStrict("UPDATE studio_agent_jobs SET expires_at=now()+interval '2 minutes' WHERE slug=$1 AND status <> 'completed'", [job.id]).catch(() => undefined);
  }, 30_000);
  heartbeat.unref();
  void backgroundQueue.run(async () => {
    const claimed = await queryStrict<{ id: string }>("UPDATE studio_agent_jobs SET status='running' WHERE slug=$1 AND status='queued' RETURNING slug AS id", [job.id]);
    if (!claimed.length) return;
    await runAsUser(options.ownerId, async () => {
      const generated = await (options.generate ?? generateConfiguredCover)(options.root, options.input, {
        config: options.config, platform: options.platform,
        onRaw: async (raw, metadata) => {
          const rawKey = `covers/revisions/${encodeURIComponent(options.ownerId)}/${job.id}/raw.${raw.extension}`;
          await putCoverRevision(rawKey, raw.buffer, raw.contentType);
          job.rawKey = rawKey;
          Object.assign(job, { styleId: metadata.style.id, styleName: metadata.style.name, typography: metadata.style.typography,
            textModel: metadata.textModel, imageModel: metadata.imageModel, brief: metadata.brief, prompt: metadata.prompt,
            restyle: metadata.restyle });
          await writeJob(job.id, options.ownerId, job);
        },
        onStage: async (stage) => {
          job.status = stage === "planning" ? "planning" : stage === "composing" ? "composing" : "generating";
          await writeJob(job.id, options.ownerId, job);
        },
      });
      const prefix = `covers/revisions/${encodeURIComponent(options.ownerId)}/${job.id}`;
      if (!job.rawKey) {
        const rawKey = `${prefix}/raw.${generated.raw.extension}`;
        await putCoverRevision(rawKey, generated.raw.buffer, generated.raw.contentType);
        job.rawKey = rawKey;
      }
      const imageKey = `${prefix}/poster.png`;
      job.typography = generated.style.typography;
      let poster = generated.poster;
      // 图生图产物自带书名排版，再合成一遍就是双书名——用户自选排版只对纯文生图生效。
      if (options.input.typography && !generated.restyle) {
        const { composeBrainstormPoster } = await import("@skoob/core");
        poster = await composeBrainstormPoster(generated.raw.buffer, options.input.title, options.input.typography);
        job.typography = options.input.typography;
      }
      await putCoverRevision(imageKey, poster, "image/png");
      Object.assign(job, { status: "completed", imageKey, styleId: generated.style.id, styleName: generated.style.name,
        textModel: generated.textModel, imageModel: generated.imageModel, prompt: generated.prompt, brief: generated.brief });
      await writeJob(job.id, options.ownerId, job);
      // The durable receipt already contains these fields and the full config snapshot.
      // A redundant object-store metadata copy must not invalidate a usable poster.
      await putCoverRevision(`${prefix}/metadata.json`, new TextEncoder().encode(JSON.stringify({ ...job, style: generated.style })), "application/json").catch(() => undefined);
    });
  }).catch(async error => {
    const phase = job.status;
    job.status = phase === "generating" && !job.rawKey ? "uncertain" : "failed";
    job.error = error instanceof Error ? error.message : String(error);
    await writeJob(job.id, options.ownerId, job).catch(() => undefined);
  }).finally(() => clearInterval(heartbeat));
  return { ...job };
}

/** Re-layout creates another durable candidate without another provider request. */
export async function saveRecomposedJob(ownerId: string, scope: Receipt["scope"], original: CoverJob, title: string, typography: CoverStyle["typography"], bytes: Uint8Array): Promise<CoverJob> {
  const id = `cover-${randomUUID()}`;
  const imageKey = `covers/revisions/${encodeURIComponent(ownerId)}/${id}/poster.png`;
  await putCoverRevision(imageKey, bytes, "image/png");
  const job: CoverJob = { ...original, status: "completed", error: undefined, id, imageKey, typography, input: { ...original.input, title, typography }, createdAt: new Date().toISOString() };
  const originalRows = await queryStrict<{ response: Receipt }>("SELECT response FROM studio_agent_jobs WHERE slug=$1 AND user_id=$2", [original.id, ownerId]);
  const receipt = originalRows[0]!.response;
  await queryStrict(`INSERT INTO studio_agent_jobs(slug,user_id,request_key,status,response,http_status,expires_at)
    VALUES($1,$2,$1,'completed',$3,200,now())`, [id, ownerId, JSON.stringify({ ...receipt, scope, job })]);
  return job;
}

export async function applyBookCover(ownerId: string, bookId: string, job: CoverJob): Promise<void> {
  if (job.status !== "completed" || !job.imageKey) throw new Error("封面尚未生成完成");
  // Preserve existing bytes before replacing the pointer, including legacy fixed-key uploads.
  const client = await requirePool().connect();
  try {
    await client.query("BEGIN");
    const rows = await client.query("SELECT cover_key FROM book WHERE slug=$1 AND owner_user_id=$2 FOR UPDATE", [bookId, ownerId]);
    if (!rows.rowCount) throw new Error("作品不存在或无权修改");
    let previous = rows.rows[0].cover_key as string | undefined;
    if (previous && !previous.startsWith("covers/revisions/")) {
      const old = await readCoverObject(previous);
      if (!old) throw new Error("无法读取旧封面，已保留当前关联，请稍后重试");
      const recoveryId = `cover-${randomUUID()}`;
      const recoveryKey = `covers/revisions/${encodeURIComponent(ownerId)}/${recoveryId}/previous.${old.contentType === "image/png" ? "png" : old.contentType === "image/webp" ? "webp" : "jpg"}`;
      await putCoverRevision(recoveryKey, old.body, old.contentType);
      const recovered: CoverJob = { id: recoveryId, status: "completed", input: { ...job.input, bookId }, createdAt: new Date().toISOString(), configVersion: 0, imageKey: recoveryKey, styleName: "原有封面" };
      await client.query(`INSERT INTO studio_agent_jobs(slug,user_id,request_key,status,response,http_status,expires_at)
        SELECT $1,$2,$1,'completed',jsonb_set(response,'{job}',$3::jsonb),200,now() FROM studio_agent_jobs WHERE slug=$4 AND user_id=$2`, [recoveryId, ownerId, JSON.stringify(recovered), job.id]);
      previous = recoveryKey;
    }
    await client.query("UPDATE book SET cover_key=$3,updated_at=now() WHERE slug=$1 AND owner_user_id=$2", [bookId, ownerId, job.imageKey]);
    await client.query("UPDATE studio_agent_jobs SET response=jsonb_set(response,'{previousCoverKey}',to_jsonb($3::text)) WHERE slug=$1 AND user_id=$2", [job.id, ownerId, previous ?? ""]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}
