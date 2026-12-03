import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
// Explicit coverage: adding a workspace must be a deliberate verification decision.
export const packages = [
  ["@skoob/engine-contracts", "packages/engine-contracts"],
  ["@skoob/memory", "packages/memory"],
  ["@skoob/web-research", "packages/web-research"],
  ["@skoob/tiangong", "packages/engines/tiangong"],
  ["@skoob/tianwang", "packages/engines/tianwang"],
  ["@skoob/core", "packages/core"],
  ["@skoob/tianmo", "packages/engines/tianmo"],
  ["@skoob/tianyan", "packages/engines/tianyan"],
  ["@skoob/studio", "packages/studio"],
  ["@skoob/studio-v2", "packages/web"],
].map(([name, directory]) => ({ name, directory }));

export const workflowTestFiles = [
  "src/__tests__/workflow-harness.test.ts",
  "src/__tests__/workflow-retry-policy.test.ts",
  "src/__tests__/workflow-continuation.test.ts",
  "src/__tests__/creation-loop-restart-integration.test.ts",
  "src/__tests__/chapter-checkpoints.test.ts",
  "src/__tests__/creation-chapter-recovery.test.ts",
  "src/__tests__/creation-chapter-restart-integration.test.ts",
  "src/__tests__/llm-call-log-pg.test.ts",
];
export const studioWorkflowTestFiles = ["src/api/creation-persistence-lease.test.ts"];

export function validateWorkflowReport(report, files = workflowTestFiles) {
  for (const file of files) {
    const result = report.testResults?.find((item) => item.name?.replaceAll("\\", "/").endsWith(`/${file}`));
    if (!result) throw new Error(`Workflow report missing designated file: ${file}`);
    if (!result.assertionResults?.length) throw new Error(`Workflow report has zero assertions: ${file}`);
    for (const assertion of result.assertionResults) {
      if (assertion.status !== "passed") throw new Error(`Workflow assertion ${assertion.status}: ${file}`);
    }
  }
}

export function integrationEnvironment(env) {
  // This guard executes before Vitest can load repository .env in globalSetup.
  const raw = env.SKOOB_TEST_DATABASE_URL?.trim();
  if (!raw) throw new Error("SKOOB_TEST_DATABASE_URL must explicitly select a dedicated test database.");
  const url = new URL(raw);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !/(^|_)test(_|$)/u.test(decodeURIComponent(url.pathname.slice(1)))) {
    throw new Error("SKOOB_TEST_DATABASE_URL must name a dedicated test database (for example skoob_ci_test).");
  }
  if (url.searchParams.has("options")) throw new Error("Test connection must not override schema options.");
  return { ...env, SKOOB_DATABASE_URL: raw, SKOOB_SECRET_KEY: randomBytes(32).toString("base64") };
}

export function runVerification(mode, { execute = spawnSync, env = process.env } = {}) {
  if (!["test", "typecheck", "workflow", "agent-runner"].includes(mode)) throw new Error(`Unknown verification mode: ${mode}`);
  const childEnv = mode === "workflow" || mode === "test" ? integrationEnvironment(env) : { ...env, SKOOB_DATABASE_URL: "" };
  const commands = [];
  if (mode !== "agent-runner") {
    // Reuse the application dependency closure, excluding the clients and server
    // themselves. Publish only changed files when the local workbench is watching.
    const buildScript = env.CI && env.CI !== "false" ? "build" : "build:verify";
    commands.push(["pnpm", ["-r", "--workspace-concurrency=1", "--filter", "@skoob/studio^...", "--filter", "@skoob/studio-v2^...", buildScript]]);
  }
  if (mode === "test" || mode === "typecheck") {
    for (const pkg of packages) {
      const manifest = JSON.parse(readFileSync(resolve(root, pkg.directory, "package.json"), "utf8"));
      if (!manifest.scripts?.[mode]) throw new Error(`Missing ${mode} script: ${pkg.name}`);
      commands.push(["pnpm", ["--filter", pkg.name, mode, ...(mode === "test" ? ["--maxWorkers=2"] : [])]]);
    }
    if (mode === "test") commands.push([process.execPath, ["--test", "scripts/verify-workspace.test.mjs", "packages/web/vite.config.test.mjs"]]);
  }
  const reportPath = resolve(root, "reports/workflow-integration.json");
  const studioReportPath = resolve(root, "reports/workflow-integration-studio.json");
  if (mode === "workflow") {
    mkdirSync(resolve(root, "reports"), { recursive: true });
    rmSync(reportPath, { force: true });
    rmSync(studioReportPath, { force: true });
    commands.push(["pnpm", ["--filter", "@skoob/core", "exec", "vitest", "run", ...workflowTestFiles, "--fileParallelism=false", "--maxWorkers=1", "--reporter=default", "--reporter=json", `--outputFile=${reportPath}`]]);
    commands.push(["pnpm", ["--filter", "@skoob/studio", "exec", "vitest", "run", ...studioWorkflowTestFiles, "--fileParallelism=false", "--maxWorkers=1", "--reporter=default", "--reporter=json", `--outputFile=${studioReportPath}`]]);
  }
  if (mode === "agent-runner") commands.push([process.execPath, ["--test", ...readdirSync(resolve(root, "services/agent-runner")).filter((name) => name.endsWith(".test.mjs")).sort().map((name) => `services/agent-runner/${name}`)]]);
  for (const [command, args] of commands) {
    console.log(`[verify:${mode}] ${command} ${args.join(" ")}`);
    const result = execute(command, args, { cwd: root, env: childEnv, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;
  }
  if (mode === "workflow") {
    validateWorkflowReport(JSON.parse(readFileSync(reportPath, "utf8")));
    validateWorkflowReport(JSON.parse(readFileSync(studioReportPath, "utf8")), studioWorkflowTestFiles);
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = runVerification(process.argv[2] ?? "test"); }
  catch (error) { console.error(`[verify] ${error.message}`); process.exitCode = 1; }
}
