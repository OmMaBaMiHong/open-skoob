import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { GeneralAgentStore, requirePool, type GeneralRunLease, type GeneralExternalTask } from "@skoob/core/db";
import { GeneralRunnerClient } from "../general-agent/runner-client.js";
import { GeneralWorkspaceService } from "../general-agent/workspace-service.js";
import { GeneralRunningPreviewService } from "../general-agent/running-preview-service.js";
import { GeneralPreviewService, createGeneralPreviewRoutes } from "../general-agent/preview-service.js";
import { createGeneralAgentRoutes } from "../general-agent/routes.js";
import { previewConfig } from "./general-preview.js";
import { agentExecutionImageId } from "./agent-execution-image.js";

export async function runningPreviewHarness() {
  const root = await mkdtemp(join(tmpdir(), "skoob-running-preview-"));
  const imageId = await agentExecutionImageId();
  const token = randomUUID();
  const env = Object.fromEntries(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "TMPDIR"].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []));
  const child = spawn(process.execPath, ["services/agent-runner/server.mjs"], { cwd: resolve(process.cwd(), "../.."), env: { ...env,
    SKOOB_AGENT_RUNNER_ROOT: join(root, "runner"), SKOOB_AGENT_RUNNER_IMAGE: imageId, SKOOB_AGENT_RUNNER_TOKEN: token, SKOOB_AGENT_RUNNER_PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  const url = await new Promise<string>((resolve, reject) => {
    let stdout = ""; const timeout = setTimeout(() => { child.kill(); reject(new Error("Runner startup timed out")); }, 10000);
    child.stderr!.resume(); child.stdout!.on("data", chunk => {
      stdout += String(chunk); const line = stdout.split("\n").find(line => line.includes('"listening"'));
      if (line) { clearTimeout(timeout); resolve(`http://127.0.0.1:${JSON.parse(line).port}`); }
    });
    child.once("exit", code => { clearTimeout(timeout); reject(new Error(`Runner startup exited ${code}`)); });
  });
  const runner = new GeneralRunnerClient(url, token); const pool = requirePool(); const store = new GeneralAgentStore(pool);
  const fixtures: { ownerId: string; sessionId: string }[] = [];
  async function fixture(source: string, config = previewConfig) {
    const ownerId = randomUUID(); const { sessionId } = await store.createSession(ownerId, randomUUID()); fixtures.push({ ownerId, sessionId });
    const { runId } = await store.submitMessage(ownerId, { messageId: randomUUID(), sessionId, parts: [{ type: "text", text: "启动网页预览" }], model: { service: "fixture", model: "fixture" },
      selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
    let lease = (await store.claimRun(runId, "preview-worker", 120000))!;
    const workspace = new GeneralWorkspaceService(pool, root, runner, async () => {});
    let live = new GeneralRunningPreviewService(pool, root, runner, async () => {});
    const previews = new GeneralPreviewService(pool, workspace.artifacts, workspace.checkpoints, config, live);
    const app = createGeneralAgentRoutes({ store, attachments: workspace.attachments, artifacts: workspace.artifacts, previews, notify: () => {},
      identify: async c => ({ userId: c.req.header("X-Test-Owner") ?? null }) });
    const id = workspace.workspaceId(lease);
    async function act(name: string, input: unknown, callId = randomUUID()) {
      const cap = [...workspace.capabilities(lease), ...live.capabilities(lease)].find(cap => cap.tool.name === name)!;
      await cap.preflight?.(input); const call = await store.prepareTool(lease, { stepKey: callId, tool: name, input, sideEffect: cap.effect !== "read", replaySafe: cap.replaySafe });
      await store.startTool(lease, call.id); const receipt = await cap.tool.execute(callId, input, undefined, undefined);
      await store.finishTool(lease, call.id, { status: "succeeded", receipt, artifacts: await cap.artifacts?.(callId) }); return { receipt, callId };
    }
    await act("workspace_write", { workspaceId: id, expectedRevision: 1, path: "server.cjs", expectedHash: null, content: source });
    async function begin(command = "node server.cjs", entryPath = "/") {
      const call = await act("workspace_start_preview", { workspaceId: id, expectedRevision: (await runner.workspace(lease, id)).revision, command, port: 8765, entryPath });
      await store.pauseRun(lease, "waiting_external", "正在启动网页服务");
      return { ...call, serviceId: (call.receipt.details as { serviceId: string }).serviceId };
    }
    async function observe() {
      const snapshot = await store.readSnapshot(ownerId, sessionId); const run = snapshot.runs.find(run => run.id === runId)!;
      const task = (run.checkpoint.externalTasks as GeneralExternalTask[]).find(task => ["pending", "running"].includes(task.state));
      if (task) { const result = await live.observe(run, task); if (result) await store.reconcileExternalTask(ownerId, run.id, run.revision, task.stepKey, result); }
      return store.readSnapshot(ownerId, sessionId);
    }
    async function completed() {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const snapshot = await observe(); const run = snapshot.runs.find(run => run.id === runId)!;
        if (!(run.checkpoint.externalTasks as GeneralExternalTask[]).some(task => ["pending", "running"].includes(task.state))) return snapshot;
        await delay(100);
      }
      throw new Error("Service did not reach a definite startup result");
    }
    return { root, pool, runner, store, ownerId, sessionId, runId, workspace, id, previews, app, publicApp: createGeneralPreviewRoutes(previews), act, begin, observe, completed,
      get live() { return live; }, get lease() { return lease; },
      restartObserver: () => { live = new GeneralRunningPreviewService(pool, root, runner, async () => {}); },
      resume: async () => { lease = (await store.claimRun(runId, "preview-resumed", 120000))!; if (!lease) throw new Error("Run did not resume after readiness"); return lease; },
    };
  }
  return { fixture, close: async () => {
    for (const scope of fixtures) {
      const rows = (await pool.query("SELECT workspace_id,request_id FROM agent_running_preview WHERE owner_id=$1 AND session_id=$2", [scope.ownerId, scope.sessionId])).rows;
      for (const row of rows) {
        try {
          const cancelled = await runner.cancelExecution(scope, row.workspace_id, row.request_id);
          if (cancelled.job) { const deadline = Date.now() + 15000; while (!(await runner.job(scope, cancelled.job.id)).result && Date.now() < deadline) await delay(100); }
        } catch { /* A request cancelled before clone creation has no runner workspace. */ }
      }
    }
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill("SIGTERM"); await exited; }
    await rm(root, { recursive: true, force: true });
  } };
}

export const serviceSource = `const http=require('node:http'),fs=require('node:fs'); fs.appendFileSync('starts.txt','1'); let count=0;
http.createServer((req,res)=>{
 if(req.url==='/redirect-local'){res.writeHead(302,{Location:'http://127.0.0.1:8765/?from=redirect'});res.end();return;}
 if(req.url==='/redirect-external'){res.writeHead(302,{Location:'http://169.254.169.254/'});res.end();return;}
 if(req.url==='/slow'){setTimeout(()=>res.end('late'),500);return;}
 if(req.url==='/count'){if(req.method==='POST')count++;res.setHeader('content-type','application/json');res.end(JSON.stringify({count,starts:fs.readFileSync('starts.txt','utf8'),headers:req.headers}));return;}
 res.setHeader('content-type','text/html; charset=utf-8');res.setHeader('set-cookie','evil=1');res.end('<!doctype html><h1>第一版</h1><button id="add">增加</button><output id="count">0</output><script>document.querySelector("#add").onclick=async()=>{const r=await fetch("/count",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});document.querySelector("#count").textContent=(await r.json()).count}</script>');
}).listen(8765,'127.0.0.1');`;
