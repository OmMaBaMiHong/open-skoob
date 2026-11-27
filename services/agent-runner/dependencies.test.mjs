import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { dependencyPlan, validatePackageUrl, publicAddress, validateDependencyBundle, fetchDependencyBundle } from "./dependencies.mjs";

const file = (path, text) => { const bytes = Buffer.from(typeof text === "string" ? text : JSON.stringify(text)); return { path, data: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.length }; };
const snapshot = files => ({ version: 1, files, byteLength: files.reduce((sum, item) => sum + item.byteLength, 0) });
const integrity = `sha512-${createHash("sha512").update("fixture").digest("base64")}`;
const npm = (entry = {}) => snapshot([file("package.json", { dependencies: { "is-number": "7.0.0" } }), file("package-lock.json", {
  lockfileVersion: 3, packages: { "": { dependencies: { "is-number": "7.0.0" } }, "node_modules/is-number": { version: "7.0.0", resolved: "https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz", integrity, ...entry } },
})]);
test("derives a stable locked npm plan and rejects missing hashes, local dependencies and foreign URLs", () => {
  const plan = dependencyPlan(npm()); assert.equal(plan.npm.length, 1); assert.equal(plan.npm[0].integrity, integrity);
  assert.equal(plan.hash, dependencyPlan(npm()).hash);
  assert.throws(() => dependencyPlan(npm({ integrity: undefined })), { code: "DEPENDENCY_LOCK_INVALID" });
  assert.throws(() => dependencyPlan(npm({ link: true, resolved: "../local" })), { code: "DEPENDENCY_LOCK_INVALID" });
  assert.throws(() => dependencyPlan(npm({ resolved: "https://attacker.invalid/one.tgz" })), { code: "DEPENDENCY_SOURCE_DENIED" });
  assert.throws(() => dependencyPlan(snapshot([file("package.json", { dependencies: { x: "^1" } })])), { code: "DEPENDENCY_LOCK_REQUIRED" });
});
test("requires pinned Python requirements and hashes instead of accepting pip switches or external URLs", () => {
  const line = `six==1.17.0 --hash=sha256:${"a".repeat(64)}`;
  assert.equal(dependencyPlan(snapshot([file("requirements.lock", line)])).python[0].version, "1.17.0");
  for (const invalid of ["six>=1", "--index-url https://private.invalid", "six @ https://private.invalid/x.whl", "six==1.17.0"]) {
    assert.throws(() => dependencyPlan(snapshot([file("requirements.lock", invalid)])), { code: "DEPENDENCY_LOCK_INVALID" });
  }
});
test("allows only fixed registry HTTPS endpoints and rejects private, special and metadata addresses", () => {
  validatePackageUrl("https://registry.npmjs.org/@scope/package/-/package-1.0.0.tgz", "npm");
  validatePackageUrl("https://files.pythonhosted.org/packages/aa/bb/example.whl", "wheel");
  for (const url of ["http://registry.npmjs.org/a.tgz", "https://registry.npmjs.org:444/a.tgz", "https://user@registry.npmjs.org/a.tgz", "https://registry.npmjs.org.evil.invalid/a.tgz", "https://169.254.169.254/latest/meta-data"]) {
    assert.throws(() => validatePackageUrl(url, "npm"), { code: "DEPENDENCY_SOURCE_DENIED" });
  }
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.1.1", "0.0.0.0", "224.1.1.1", "::1", "::ffff:127.0.0.1"]) assert.equal(publicAddress(ip), false, ip);
  assert.equal(publicAddress("104.16.27.34"), true);
});
test("rejects corrupted package bytes and names that would escape the read-only archive", () => {
  const bytes = Buffer.from("fixture");
  const archive = { filename: "000.tgz", data: bytes.toString("base64"), byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const bundle = { version: 1, planHash: "a".repeat(64), npm: true, python: false, archives: [archive] };
  assert.equal(validateDependencyBundle(bundle).archives.length, 1);
  assert.throws(() => validateDependencyBundle({ ...bundle, archives: [{ ...archive, filename: "../outside.tgz" }] }), { code: "DEPENDENCY_INTEGRITY" });
  assert.throws(() => validateDependencyBundle({ ...bundle, archives: [{ ...archive, data: Buffer.from("changed").toString("base64") }] }), { code: "DEPENDENCY_INTEGRITY" });
});
test("revalidates cached bytes against the original lock, even if the cache's own checksum changed too", () => {
  const plan = dependencyPlan(npm()); const bytes = Buffer.from("changed");
  const bundle = { version: 1, planHash: plan.hash, npm: true, python: false, archives: [{ filename: "0.tgz", data: bytes.toString("base64"),
    byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }] };
  assert.throws(() => validateDependencyBundle(bundle, plan), { code: "DEPENDENCY_INTEGRITY" });
});
test("prepared resolver archives still have to match the actual lock before entering the execution bundle", async () => {
  const plan = dependencyPlan(npm());
  const prepared = { filename: "0.tgz", data: Buffer.from("fixture").toString("base64") };
  const bundle = await fetchDependencyBundle(plan, undefined, [prepared]);
  assert.equal(bundle.archives[0].byteLength, 7); validateDependencyBundle(bundle, plan);
  await assert.rejects(fetchDependencyBundle(plan, undefined, [{ ...prepared, data: Buffer.from("changed").toString("base64") }]), { code: "DEPENDENCY_INTEGRITY" });
});
test("Python bundle preparation requires image-selected archives instead of fetching all locked platform hashes", async () => {
  const plan = dependencyPlan(snapshot([file("requirements.lock", `example==1.0 --hash=sha256:${"a".repeat(64)}`)]));
  await assert.rejects(fetchDependencyBundle(plan), { code: "DEPENDENCY_LOCK_REQUIRED" });
});
