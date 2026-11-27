import { before, test, mock } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { docker } from "./docker-cli.mjs";
import { selectNpmPlan } from "./npm-resolver.mjs";
import { dependencyPlan } from "./dependencies.mjs";
import { DockerExecutor } from "./docker-executor.mjs";

let imageId;
before(async () => { imageId = JSON.parse((await docker(["image", "inspect", "skoob-agent-execution:2026-09-11"])).stdout)[0].Id; });
const integrity = `sha512-${createHash("sha512").update("fixture").digest("base64")}`;
function fixture(pkg, packages) {
  const lock = { name: "platform-fixture", version: "1.0.0", lockfileVersion: 3, requires: true, packages: {
    "": { name: "platform-fixture", version: "1.0.0", ...pkg },
    ...Object.fromEntries(Object.entries(packages).map(([name, fields]) => [`node_modules/${name}`, {
      version: "1.0.0", resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`, integrity, ...fields,
    }])),
  } };
  return { files: Object.entries({ "package.json": { name: "platform-fixture", version: "1.0.0", ...pkg }, "package-lock.json": lock })
    .map(([path, value]) => ({ path, data: Buffer.from(JSON.stringify(value)).toString("base64") })) };
}
const select = snapshot => selectNpmPlan({ snapshot, id: randomUUID(), imageId, signal: AbortSignal.timeout(30000) });
test("fixed-image npm removes foreign optional branches but retains shared dependencies without network", async () => {
  const snapshot = fixture({ dependencies: { shared: "1.0.0" }, optionalDependencies: { foreign: "1.0.0", linux: "1.0.0" } }, {
    foreign: { optional: true, os: ["darwin"], dependencies: { private: "1.0.0", shared: "1.0.0" } },
    private: { optional: true }, shared: {}, linux: { optional: true, os: ["linux"] },
  });
  const original = JSON.stringify(snapshot); const dns = mock.method(Resolver.prototype, "resolve4", async () => { throw new Error("selection must stay offline"); });
  try {
    const plan = await select(snapshot);
    assert.deepEqual(plan.npm.map(item => item.path).sort(), ["node_modules/linux", "node_modules/shared"]);
    assert.equal(plan.hash, dependencyPlan(snapshot).hash);
    assert.equal(JSON.stringify(snapshot), original);
    assert.equal(dns.mock.callCount(), 0);
  } finally { dns.mock.restore(); }
});
test("a required incompatible package fails instead of being silently omitted", async () => {
  await assert.rejects(select(fixture({ dependencies: { foreign: "1.0.0" } }, { foreign: { os: ["darwin"] } })), error => {
    assert.equal(error.code, "DEPENDENCY_RESOLUTION_FAILED"); assert.match(error.message, /Unsupported platform/); return true;
  });
});
test("npm evaluates libc, negative CPU rules and optional engine requirements inside the target image", async () => {
  const optionalDependencies = Object.fromEntries(["glibc", "musl", "impossible", "engine", "portable"].map(name => [name, "1.0.0"]));
  const plan = await select(fixture({ optionalDependencies }, {
    glibc: { optional: true, os: ["linux"], libc: ["glibc"] }, musl: { optional: true, libc: ["musl"] },
    impossible: { optional: true, cpu: ["!arm64", "!x64"] }, engine: { optional: true, engines: { node: "<1" } },
    portable: { optional: true, cpu: ["!mips"] },
  }));
  assert.deepEqual(plan.npm.map(item => item.path).sort(), ["node_modules/glibc", "node_modules/portable"]);
});
test("archive quota counts selected packages while the full portable lock stays intact", async () => {
  const names = Array.from({ length: 130 }, (_, i) => `foreign-${i}`);
  const snapshot = fixture({ dependencies: { shared: "1.0.0" }, optionalDependencies: Object.fromEntries(names.map(name => [name, "1.0.0"])) },
    { shared: {}, ...Object.fromEntries(names.map(name => [name, { os: ["darwin"], optional: true }])) });
  assert.equal(dependencyPlan(snapshot).npm.length, 131);
  assert.equal((await select(snapshot)).npm.length, 1);
});
test("platform filtering never excuses an untrusted source or missing original hash", async () => {
  await assert.rejects(select(fixture({ optionalDependencies: { foreign: "1.0.0" } }, {
    foreign: { optional: true, os: ["darwin"], resolved: "https://attacker.invalid/x.tgz" },
  })), { code: "DEPENDENCY_SOURCE_DENIED" });
  await assert.rejects(select(fixture({ optionalDependencies: { foreign: "1.0.0" } }, {
    foreign: { optional: true, os: ["darwin"], integrity: undefined },
  })), { code: "DEPENDENCY_LOCK_INVALID" });
});
test("selected dependencies still enforce the archive quota", async () => {
  const names = Array.from({ length: 129 }, (_, i) => `required-${i}`);
  await assert.rejects(select(fixture({ dependencies: Object.fromEntries(names.map(name => [name, "1.0.0"])) },
    Object.fromEntries(names.map(name => [name, {}])))), { code: "DEPENDENCY_RESOURCE_LIMIT" });
});
test("an incomplete imported lock cannot silently resolve another version during selection", async () => {
  const snapshot = fixture({ dependencies: { missing: "1.0.0" } }, {});
  await assert.rejects(select(snapshot), { code: "DEPENDENCY_RESOLUTION_FAILED" });
});
test("runner health accepts the selected image and rejects an older image without platform selection", async () => {
  assert.equal((await new DockerExecutor(imageId).verifyImage()).imageId, imageId);
  const name = `skoob-platform-policy-${randomUUID()}`; const reference = `skoob-agent-execution:policy-${randomUUID()}`;
  try {
    await docker(["create", "--name", name, "--network=none", imageId, "true"]);
    await docker(["commit", "--change", "LABEL skoob.agent.dependency-selection=0", name, reference]);
    const old = JSON.parse((await docker(["image", "inspect", reference])).stdout)[0].Id;
    await assert.rejects(new DockerExecutor(old).verifyImage(), { code: "RUNNER_POLICY_MISMATCH" });
  } finally {
    await docker(["container", "rm", "--force", name]);
    await docker(["image", "rm", reference]);
  }
});
