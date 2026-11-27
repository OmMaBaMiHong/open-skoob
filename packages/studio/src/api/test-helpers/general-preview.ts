import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { GeneralAgentStore, requirePool } from "@skoob/core/db";
import { GeneralArtifactService, GeneralAttachmentService } from "@skoob/core";
import { GeneralRunnerClient, verifyRunnerSnapshot, type RunnerSnapshot } from "../general-agent/runner-client.js";
import { WorkspaceCheckpoints } from "../general-agent/workspace-checkpoints.js";
import { GeneralPreviewService } from "../general-agent/preview-service.js";
import { createGeneralAgentRoutes } from "../general-agent/routes.js";

// The preview tests exercise real PG, managed storage, checkpoints and HTTP.
// Only the already-produced runner snapshot is a fixture; no code execution is claimed.
class SnapshotFixture extends GeneralRunnerClient {
  current!: RunnerSnapshot;
  override async snapshot() { return this.current; }
}
export const previewConfig = { applicationOrigin: "http://app.skoob.localhost:9100", previewOrigin: "http://preview.skoobusercontent.localhost:9101" };
export const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

export async function previewFixture(root: string, files?: Record<string, string>, config = previewConfig, entry = "index.html") {
  const pool = requirePool(); const store = new GeneralAgentStore(pool);
  const ownerId = randomUUID(); const { sessionId } = await store.createSession(ownerId, randomUUID());
  const { runId } = await store.submitMessage(ownerId, { messageId: randomUUID(), sessionId, parts: [{ type: "text", text: "预览这个网页" }],
    model: { service: "fixture", model: "fixture" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
  const lease = (await store.claimRun(runId, "preview-test", 120_000))!;
  const artifacts = new GeneralArtifactService(pool, root); const attachments = new GeneralAttachmentService(pool, root);
  const runner = new SnapshotFixture("http://unused-runner.invalid", randomUUID());
  const checkpoints = new WorkspaceCheckpoints(pool, root, runner); const workspaceId = randomUUID();
  let revision = 0;
  async function save(next: Record<string, string>) {
    const entries = Object.entries(next).map(([path, text]) => {
      const bytes = Buffer.from(text);
      return { path, data: bytes.toString("base64"), byteLength: bytes.length, sha256: digest(bytes), executable: false };
    });
    runner.current = verifyRunnerSnapshot({ version: 1, files: entries, byteLength: entries.reduce((n, file) => n + file.byteLength, 0) });
    if (!revision) await pool.query("INSERT INTO agent_workspace(slug,owner_id,session_id,runner_id,status) VALUES($1,$2,$3,$4,'ready')", [workspaceId, ownerId, sessionId, runner.identity]);
    revision++;
    await checkpoints.persist(lease, { id: workspaceId, revision, incarnation: "fixture-instance", activeJobId: null });
  }
  if (files) await save(files);
  async function publish(bytes: string, mimeType = "text/html", metadata: Record<string, unknown> = {}) {
    const step = randomUUID(); const call = await store.prepareTool(lease, { stepKey: step, tool: "workspace_write", input: {}, sideEffect: true });
    await store.startTool(lease, call.id);
    const artifact = await artifacts.stage(lease, step, { kind: "code", title: "预览示例", filename: basename(entry), mimeType, bytes: Buffer.from(bytes), sourceRefs: [], metadata });
    await store.finishTool(lease, call.id, { status: "succeeded", receipt: {}, artifacts: [artifact] });
    return artifact;
  }
  const html = files?.[entry] ?? "<!doctype html><h1>原始页面</h1>";
  const artifact = await publish(html, "text/html", files ? { workspaceId, workspaceRevision: revision, path: entry } : {});
  const service = new GeneralPreviewService(pool, artifacts, checkpoints, config);
  const dependencies = { store, attachments, artifacts, previews: service, notify: () => {}, identify: async (c: { req: { header: (name: string) => string | undefined } }) => ({ userId: c.req.header("X-Test-Owner") ?? null }) };
  return { pool, lease, ownerId, sessionId, artifacts, artifact, checkpoints, workspaceId, html, service, save, publish, dependencies,
    app: createGeneralAgentRoutes(dependencies), open: () => service.create(ownerId, sessionId, artifact.id, artifact.revision) };
}
