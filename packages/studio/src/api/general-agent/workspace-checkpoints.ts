import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { z } from "zod";
import { bookFs } from "@skoob/core";
import { GeneralAgentError, type GeneralRunLease, type requirePool } from "@skoob/core/db";
import { type GeneralRunnerBackend, RunnerRequestError, verifyRunnerSnapshot, type RunnerScope, type RunnerWorkspace } from "./runner-client.js";

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const Ref = z.object({ kind: z.literal("managed_workspace_snapshot"), key: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.number().int().positive(), byteLength: z.number().int().nonnegative().max(90 * 1024 * 1024), runnerIncarnation: z.string().optional() });

/** Durable file versions remain in business storage when a runner disappears.
 * Recovery copies a validated checkpoint; it never imports jobs or replays code. */
export class WorkspaceCheckpoints {
  constructor(readonly pool: ReturnType<typeof requirePool>, readonly root: string, readonly runner: GeneralRunnerBackend) {}
  private domain(scope: RunnerScope) { return `general-workspaces-${hash(scope.sessionId)}`; }
  /** 在事务里调用时传入事务自己的连接：另起连接查询要等事务结束（内嵌库单会话下就是卡死）。 */
  async read(scope: RunnerScope, id: string, revision: number, db: Pick<typeof this.pool, "query"> = this.pool) {
    const result = await db.query(`SELECT v.manifest_ref FROM agent_workspace_version v JOIN agent_workspace w ON w.slug=v.workspace_id
      WHERE w.slug=$1 AND w.owner_id=$2 AND w.session_id=$3 AND v.revision=$4`, [id, scope.ownerId, scope.sessionId, revision]);
    if (!result.rows[0]) throw new GeneralAgentError("CHECKPOINT_NOT_FOUND", "这个工作区版本没有可核实的持久快照", 404);
    const parsed = Ref.safeParse(result.rows[0].manifest_ref);
    if (!parsed.success) throw new GeneralAgentError("STORAGE_INTEGRITY", "工作区快照索引无效");
    const ref = parsed.data;
    const key = resolve(this.root, "uploads", this.domain(scope), id, `${revision}-${ref.sha256}.json`);
    if (ref.key !== key || ref.revision !== revision) throw new GeneralAgentError("STORAGE_INTEGRITY", "工作区快照不属于指定会话及版本");
    let bytes: Buffer;
    try { bytes = Buffer.from(await bookFs.readFileBinary(key)); }
    catch { throw new GeneralAgentError("CHECKPOINT_NOT_FOUND", "已登记的工作区快照原件缺失，不能恢复空工作区", 404); }
    if (bytes.length !== ref.byteLength || hash(bytes) !== ref.sha256) throw new GeneralAgentError("STORAGE_INTEGRITY", "工作区快照内容校验失败");
    try { return verifyRunnerSnapshot(JSON.parse(bytes.toString("utf8"))); }
    catch { throw new GeneralAgentError("STORAGE_INTEGRITY", "工作区快照中的路径、文件hash或容量校验失败"); }
  }
  async persist(scope: RunnerScope, workspace: RunnerWorkspace, signal?: AbortSignal) {
    const snapshot = await this.runner.snapshot(scope, workspace.id, workspace.revision, signal, workspace.incarnation);
    const bytes = Buffer.from(JSON.stringify(snapshot)); const sha256 = hash(bytes); const domainId = this.domain(scope);
    const owned = await this.pool.query(`INSERT INTO workspace_root(domain,domain_id,owner_user_id,title)
      VALUES('uploads',$1,$2,'智能体代码工作区') ON CONFLICT(domain,domain_id) DO UPDATE SET updated_at=now()
      WHERE workspace_root.owner_user_id=EXCLUDED.owner_user_id RETURNING domain_id`, [domainId, scope.ownerId]);
    if (!owned.rowCount) throw new GeneralAgentError("FORBIDDEN_RESOURCE", "工作区快照不可访问", 403);
    const key = resolve(this.root, "uploads", domainId, workspace.id, `${workspace.revision}-${sha256}.json`);
    await bookFs.mkdir(join(key, ".."), { recursive: true }); await bookFs.writeFileBinary(key, bytes);
    if (hash(await bookFs.readFileBinary(key)) !== sha256) throw new GeneralAgentError("STORAGE_INTEGRITY", "工作区快照保存校验失败");
    const ref = { kind: "managed_workspace_snapshot", key, sha256, revision: workspace.revision, byteLength: bytes.length, runnerIncarnation: workspace.incarnation };
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const row = (await db.query("SELECT *, slug AS id FROM agent_workspace WHERE slug=$1 AND owner_id=$2 AND session_id=$3 FOR UPDATE", [workspace.id, scope.ownerId, scope.sessionId])).rows[0];
      if (!row) throw new GeneralAgentError("NOT_FOUND", "工作区尚未登记", 404);
      if (row.runner_id !== this.runner.identity || (row.manifest_ref.runnerIncarnation && row.manifest_ref.runnerIncarnation !== workspace.incarnation)) {
        throw new GeneralAgentError("WORKSPACE_REPLACED", "工作区已迁移，旧节点不能更新快照");
      }
      const version = await db.query(`INSERT INTO agent_workspace_version(workspace_id,revision,manifest_ref) VALUES($1,$2,$3)
        ON CONFLICT(workspace_id,revision) DO UPDATE SET manifest_ref=agent_workspace_version.manifest_ref
        WHERE agent_workspace_version.manifest_ref->>'sha256'=EXCLUDED.manifest_ref->>'sha256' RETURNING revision`, [workspace.id, workspace.revision, ref]);
      if (!version.rowCount) throw new GeneralAgentError("STORAGE_INTEGRITY", "同一工作区版本不能替换为不同内容");
      await db.query(`UPDATE agent_workspace SET revision=$4,manifest_ref=$5,status=$6,updated_at=now()
        WHERE slug=$1 AND owner_id=$2 AND session_id=$3 AND revision<=$4`, [workspace.id, scope.ownerId, scope.sessionId, workspace.revision, ref, workspace.activeJobId ? "running" : "ready"]);
      await db.query("COMMIT"); return snapshot;
    } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
  }
  async recover(lease: GeneralRunLease, id: string, expectedRevision: number, callId: string, signal?: AbortSignal) {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const row = (await db.query("SELECT *, slug AS id FROM agent_workspace WHERE slug=$1 AND owner_id=$2 AND session_id=$3 FOR UPDATE", [id, lease.ownerId, lease.sessionId])).rows[0];
      if (!row) throw new GeneralAgentError("NOT_FOUND", "工作区尚未登记", 404);
      if (row.revision !== expectedRevision) throw new GeneralAgentError("FILE_CHANGED", "已保存工作区版本变化，请先重新读取");
      const active = await db.query(`SELECT 1 FROM agent_run r WHERE r.owner_id=$1 AND r.session_id=$2 AND (
        EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(r.checkpoint->'externalTasks','[]'::jsonb)) t
          WHERE t->>'kind'='workspace_exec' AND t->>'resourceId'=$3 AND t->>'state' IN ('pending','running'))
        OR EXISTS(SELECT 1 FROM agent_tool_call c WHERE c.run_id=r.slug AND c.input->>'workspaceId'=$3
          AND c.side_effect AND c.status IN ('prepared','executing','unknown') AND NOT(c.run_id=$4 AND c.logical_step_key=$5))) LIMIT 1`,
      [lease.ownerId, lease.sessionId, id, lease.id, callId]);
      if (active.rowCount) throw new GeneralAgentError("WORKSPACE_BUSY", "旧工作区仍有未完成或结果待核实的操作，不能迁移或重跑");
      const snapshot = await this.read(lease, id, expectedRevision, db);
      let current: RunnerWorkspace | undefined;
      try { current = await this.runner.workspace(lease, id, signal); }
      catch (error) { if (!(error instanceof RunnerRequestError && error.code === "NOT_FOUND" && error.definitive)) throw error; }
      if (current && row.runner_id === this.runner.identity && current.incarnation === row.manifest_ref.runnerIncarnation) {
        await db.query("COMMIT"); return current;
      }
      const requestId = `recover-${hash(JSON.stringify([id, row.runner_id, row.manifest_ref, this.runner.identity])).slice(0, 48)}`;
      const workspace = await this.runner.recover(lease, id, { requestId, revision: expectedRevision, snapshot }, signal);
      if (workspace.id !== id || workspace.revision !== expectedRevision || workspace.activeJobId) throw new RunnerRequestError("RUNNER_INVALID_RESPONSE", "恢复回执不匹配已保存版本", false);
      const restored = await this.runner.snapshot(lease, id, expectedRevision, signal, workspace.incarnation);
      if (hash(JSON.stringify(restored)) !== hash(JSON.stringify(snapshot))) throw new GeneralAgentError("STORAGE_INTEGRITY", "新节点实际文件与原快照不一致");
      // Lock only at commit, after potentially slow storage/runner IO. The
      // transaction's now() is stale here, so check the actual wall clock.
      const activeLease = await db.query(`SELECT slug AS id FROM agent_run WHERE slug=$1 AND owner_id=$2 AND session_id=$3
        AND lease_owner=$4 AND lease_epoch=$5 AND lease_until>clock_timestamp() AND status='running' AND NOT cancel_requested FOR UPDATE`,
      [lease.id, lease.ownerId, lease.sessionId, lease.worker, lease.epoch]);
      if (!activeLease.rowCount) throw new GeneralAgentError("LEASE_LOST", "恢复任务执行权已变化，未切换业务工作区");
      await db.query(`UPDATE agent_workspace SET runner_id=$4,manifest_ref=$5,status='ready',updated_at=now()
        WHERE slug=$1 AND owner_id=$2 AND session_id=$3`, [id, lease.ownerId, lease.sessionId, this.runner.identity, { ...row.manifest_ref, runnerIncarnation: workspace.incarnation }]);
      await db.query("COMMIT"); return workspace;
    } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
  }
}
