import { randomUUID } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createRequire } from "node:module";
const require = createRequire(new URL("../packages/core/package.json", import.meta.url));
const { config } = require("dotenv");
const { Pool } = require("pg");
const { PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadBucketCommand } = require("@aws-sdk/client-s3");

const { values } = parseArgs({ options: { root: { type: "string" }, schema: { type: "string" }, "probe-storage": { type: "boolean", default: false } } });
const root = resolve(values.root ?? process.cwd());
config({ path: resolve(root, ".env"), override: false });
const report: Record<string, unknown> = {
  database: "missing", storage: "unverified", textTools: "unverified", vision: "unverified",
  imageGenerate: "unverified", imageEdit: "unverified", runner: "missing", novelRuntime: "unverified",
  stubEnabled: Boolean(process.env.SKOOB_AGENT_LLM_STUB), missing: [] as string[], checks: {} as Record<string, unknown>,
};
const checks = report.checks as Record<string, unknown>;
const missing = report.missing as string[];

if (process.env.SKOOB_DATABASE_URL) {
  const url = new URL(process.env.SKOOB_DATABASE_URL);
  if (values.schema) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(values.schema)) throw new Error("Invalid schema name");
    url.searchParams.set("options", "-c search_path=" + values.schema);
  }
  const pool = new Pool({ connectionString: url.toString(), connectionTimeoutMillis: 5000 });
  try {
    const tables = ["agent_session", "agent_attachment", "agent_attachment_segment", "agent_input", "agent_run", "agent_tool_call", "agent_public_event", "agent_artifact", "agent_workspace"];
    const result = await pool.query("SELECT name,to_regclass(name) IS NOT NULL AS present FROM unnest($1::text[]) AS name", [tables]);
    const absent = result.rows.filter(row => !row.present).map(row => row.name);
    report.database = absent.length ? "missing" : "ready";
    checks.databaseMissingTables = absent;
    if (absent.length) missing.push("general agent database migration");
  } catch { report.database = "failed"; missing.push("reachable PostgreSQL"); }
  finally { await pool.end(); }
} else missing.push("SKOOB_DATABASE_URL");

const { getS3, bucketName } = await import("../packages/core/src/db/source-store.ts");
const s3 = getS3();
if (s3) {
  checks.storageKind = "s3";
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucketName() }));
    if (values["probe-storage"]) {
      const key = "general-agent-validation/" + randomUUID() + "/probe.txt";
      const text = "general-agent-readiness:" + randomUUID();
      try {
        await s3.send(new PutObjectCommand({ Bucket: bucketName(), Key: key, Body: text, ContentType: "text/plain" }));
        const saved = await s3.send(new GetObjectCommand({ Bucket: bucketName(), Key: key }));
        if (await saved.Body?.transformToString() !== text) throw new Error("Storage content mismatch");
        report.storage = "ready";
      } finally { await s3.send(new DeleteObjectCommand({ Bucket: bucketName(), Key: key })); }
    } else checks.storageWriteProbe = "not requested";
  } catch { report.storage = "failed"; missing.push("verified S3 read/write access"); }
  finally { s3.destroy(); }
} else {
  checks.storageKind = "local-managed-files";
  try { await access(root, constants.R_OK | constants.W_OK); checks.localRootAccessible = true; }
  catch { report.storage = "failed"; checks.localRootAccessible = false; }
  checks.storageWriteProbe = "validated separately by general-agent-attachments.test.ts";
}

try {
  const project = JSON.parse(await readFile(resolve(root, "skoob.json"), "utf8"));
  checks.textModelConfigured = Boolean(project.llm?.model || project.llm?.defaultModel);
  checks.imageConfigurationPresent = Boolean(project.image || project.imageGeneration || project.llm?.overrides?.image);
} catch { checks.textModelConfigured = false; }
checks.userModelCredentials = "require authenticated owner; not inspected by this environment probe";
for (const key of ["textTools", "vision", "imageGenerate", "imageEdit"]) missing.push(key + ": real authenticated provider verification");
checks.novelRuntimeCode = {};
for (const name of ["tianwang", "tianyan", "tiangong"]) {
  try { await access(resolve(root, "packages/engines", name, "dist")); (checks.novelRuntimeCode as Record<string, boolean>)[name] = true; }
  catch { (checks.novelRuntimeCode as Record<string, boolean>)[name] = false; }
}
const runnerUrl = process.env.SKOOB_AGENT_RUNNER_URL;
if (runnerUrl) {
  try {
    const response = await fetch(new URL("health", runnerUrl.endsWith("/") ? runnerUrl : runnerUrl + "/"), {
      headers: process.env.SKOOB_AGENT_RUNNER_TOKEN ? { Authorization: "Bearer " + process.env.SKOOB_AGENT_RUNNER_TOKEN } : {},
      signal: AbortSignal.timeout(5000),
    });
    report.runner = response.ok ? "unverified" : "failed";
    checks.runnerHealthReachable = response.ok;
    missing.push("runner: real execution, isolation and recovery verification");
  } catch { report.runner = "failed"; missing.push("reachable runner endpoint"); }
} else missing.push("SKOOB_AGENT_RUNNER_URL");
if (report.stubEnabled) missing.push("disable model stub for real provider acceptance");
console.log(JSON.stringify(report, null, 2));
