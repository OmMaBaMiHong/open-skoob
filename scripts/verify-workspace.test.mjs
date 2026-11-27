import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { packages, workflowTestFiles, studioWorkflowTestFiles, validateWorkflowReport, runVerification, integrationEnvironment } from "./verify-workspace.mjs";

test("a missing explicit test database fails before any package command or .env loading", () => {
  const result = spawnSync(process.execPath, ["scripts/verify-workspace.mjs", "workflow"], {
    env: { ...process.env, SKOOB_TEST_DATABASE_URL: "", SKOOB_DATABASE_URL: "postgres://localhost/production" },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SKOOB_TEST_DATABASE_URL/);
  assert.doesNotMatch(result.stdout, /vitest|prebuild/);
});

test("a failed package command preserves its exit code and stops downstream execution", () => {
  let calls = 0;
  const status = runVerification("typecheck", { execute: () => ({ status: ++calls === 2 ? 7 : 0 }) });
  assert.equal(status, 7);
  assert.equal(calls, 2);
});

test("successful test orchestration runs all ten packages plus Node suites", () => {
  const commands = [];
  assert.equal(runVerification("test", { env: { SKOOB_TEST_DATABASE_URL: "postgresql://localhost/skoob_ci_test" }, execute: (command, args) => { commands.push([command, args]); return { status: 0 }; } }), 0);
  for (const pkg of packages) assert(commands.some(([, args]) => args.includes(pkg.name) && args.includes("test")), pkg.name);
  assert.equal(packages.length, 10);
  assert(commands.some(([, args]) => args.includes("packages/web/vite.config.test.mjs")));
  assert(!commands.some(([, args]) => args.includes("@skoob/desktop")));
});

const report = () => ({ testResults: workflowTestFiles.map((file) => ({ name: `/checkout/packages/core/${file}`, assertionResults: [{ status: "passed" }] })) });
test("workflow reports must contain real passing assertions in every designated file", () => {
  assert.doesNotThrow(() => validateWorkflowReport(report()));
  const skipped = report(); skipped.testResults[0].assertionResults[0].status = "pending";
  assert.throws(() => validateWorkflowReport(skipped), /pending/);
  const missing = report(); missing.testResults.pop();
  assert.throws(() => validateWorkflowReport(missing), /missing/);
  const empty = report(); empty.testResults[1].assertionResults = [];
  assert.throws(() => validateWorkflowReport(empty), /zero/);
});

test("the explicit integration connection must name a dedicated test database", () => {
  let calls = 0;
  assert.throws(() => runVerification("workflow", { env: { SKOOB_TEST_DATABASE_URL: "postgres://localhost/skoob" }, execute: () => { calls++; return { status: 0 }; } }), /test database/);
  assert.equal(calls, 0);
});

test("integration explicitly replaces any inherited business connection", () => {
  const testUrl = "postgresql://localhost/skoob_ci_test";
  assert.equal(integrationEnvironment({ SKOOB_TEST_DATABASE_URL: testUrl, SKOOB_DATABASE_URL: "postgresql://localhost/production" }).SKOOB_DATABASE_URL, testUrl);
});

test("the complete test entry requires an explicit database before spawning commands", () => {
  let calls = 0;
  assert.throws(() => runVerification("test", { env: {}, execute: () => { calls++; return { status: 0 }; } }), /SKOOB_TEST_DATABASE_URL/);
  assert.equal(calls, 0);
});

test("every complete-test subprocess receives the explicitly selected test database", () => {
  const testUrl = "postgresql://localhost/skoob_ci_test";
  assert.equal(runVerification("test", {
    env: { SKOOB_TEST_DATABASE_URL: testUrl, SKOOB_DATABASE_URL: "postgresql://localhost/production" },
    execute: (_command, _args, options) => { assert.equal(options.env.SKOOB_DATABASE_URL, testUrl); return { status: 0 }; },
  }), 0);
});

test("real chapter restart and call-log PG files are mandatory and cannot be skipped", () => {
  for (const file of ["src/__tests__/creation-chapter-restart-integration.test.ts", "src/__tests__/llm-call-log-pg.test.ts"]) {
    assert(workflowTestFiles.includes(file), file);
    const skipped = report();
    skipped.testResults.find((item) => item.name.endsWith(file)).assertionResults[0].status = "pending";
    assert.throws(() => validateWorkflowReport(skipped), /pending/);
  }
});

test("the Studio finalization PG report must contain passing assertions and cannot be missing or skipped", () => {
  const file = "src/api/creation-persistence-lease.test.ts";
  assert(studioWorkflowTestFiles.includes(file));
  const studioReport = { testResults: [{ name: `/checkout/packages/studio/${file}`, assertionResults: [{ status: "passed" }] }] };
  assert.doesNotThrow(() => validateWorkflowReport(studioReport, studioWorkflowTestFiles));
  studioReport.testResults[0].assertionResults[0].status = "pending";
  assert.throws(() => validateWorkflowReport(studioReport, studioWorkflowTestFiles), /pending/);
  assert.throws(() => validateWorkflowReport({ testResults: [] }, studioWorkflowTestFiles), /missing/);
});

test("the test environment replaces business encryption keys with one isolated 32-byte key", () => {
  const businessKey = Buffer.alloc(32, 1).toString("base64");
  const fixture = integrationEnvironment({ SKOOB_TEST_DATABASE_URL: "postgresql://localhost/skoob_ci_test", SKOOB_SECRET_KEY: businessKey });
  assert(fixture.SKOOB_SECRET_KEY !== businessKey, "test key must replace the inherited business key");
  assert.equal(Buffer.from(fixture.SKOOB_SECRET_KEY, "base64").length, 32);
  const keys = new Set();
  assert.equal(runVerification("test", {
    env: { SKOOB_TEST_DATABASE_URL: "postgresql://localhost/skoob_ci_test", SKOOB_SECRET_KEY: businessKey },
    execute: (_command, _args, options) => {
      assert(options.env.SKOOB_SECRET_KEY !== businessKey, "subprocess must use an isolated test key");
      assert.equal(Buffer.from(options.env.SKOOB_SECRET_KEY, "base64").length, 32);
      keys.add(options.env.SKOOB_SECRET_KEY);
      return { status: 0 };
    },
  }), 0);
  assert.equal(keys.size, 1);
});
