import { test, mock } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Resolver } from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { registryBytes } from "./dependencies.mjs";

async function fixture(behaviors, action, addresses = ["104.16.27.34", "104.16.26.34"]) {
  const ips = []; const agents = []; const cancelled = new AbortController(); let calls = 0;
  const dns = mock.method(Resolver.prototype, "resolve4", async () => addresses);
  const request = mock.method(https, "request", (_url, options, callback) => {
    options.lookup("registry.npmjs.org", {}, (_error, ip) => ips.push(ip));
    agents.push(options.agent);
    const behavior = behaviors[calls++]; const req = new EventEmitter();
    req.setTimeout = () => req;
    req.destroy = error => { req.destroyed = true; queueMicrotask(() => req.emit("error", error)); return req; };
    req.end = () => queueMicrotask(() => {
      if (behavior === "reset") { req.emit("error", Object.assign(new Error("connection reset"), { code: "ECONNRESET" })); return; }
      if (behavior === "cancel") { cancelled.abort(); req.emit("error", new Error("aborted")); return; }
      const response = new EventEmitter(); response.statusCode = behavior === "denied" ? 403 : 200; response.destroy = () => {};
      callback(response); response.emit("data", Buffer.from(behavior === "large" ? "too-many-bytes" : "ok"));
      if (!req.destroyed) response.emit("end");
    });
    return req;
  });
  syncBuiltinESMExports();
  try { await action({ ips, agents, cancelled, calls: () => calls }); }
  finally { request.mock.restore(); dns.mock.restore(); syncBuiltinESMExports(); }
}
const read = signal => registryBytes("https://registry.npmjs.org/example/-/example.tgz", "npm", 4, signal);
test("an interrupted registry GET retries once with another verified public IP", () => fixture(["reset", "ok"], async f => {
  assert.equal((await read(f.cancelled.signal)).toString(), "ok");
  assert.deepEqual(f.ips, ["104.16.27.34", "104.16.26.34"]); assert.equal(f.calls(), 2);
}));
test("registry retries stop after two transport failures", () => fixture(["reset", "reset", "ok"], async f => {
  await assert.rejects(read(f.cancelled.signal), { code: "DEPENDENCY_FETCH_FAILED", message: "官方依赖源registry.npmjs.org读取失败（ECONNRESET），未启动用户代码" }); assert.equal(f.calls(), 2);
}));
test("denied HTTP responses, capacity limits and cancellation never trigger a retry", async () => {
  for (const [behavior, code] of [["denied", "DEPENDENCY_FETCH_FAILED"], ["large", "DEPENDENCY_RESOURCE_LIMIT"], ["cancel", "DEPENDENCY_FETCH_ABORTED"]]) {
    await fixture([behavior, "ok"], async f => { await assert.rejects(read(f.cancelled.signal), { code }); assert.equal(f.calls(), 1); });
  }
});
test("a DNS result containing a private address is rejected before any connection", () => fixture(["ok"], async f => {
  await assert.rejects(read(f.cancelled.signal), { code: "DEPENDENCY_SOURCE_DENIED" }); assert.equal(f.calls(), 0);
}, ["104.16.27.34", "127.0.0.1"]));
test("connection pools are bounded and keyed by both registry hostname and verified address", () => fixture(["ok"], async f => {
  await read(f.cancelled.signal); const agent = f.agents[0];
  assert.equal(agent.keepAlive, true); assert.equal(agent.maxTotalSockets, 8); assert.equal(agent.maxSockets, 2);
  const options = { host: "registry.npmjs.org", port: 443, registryAddress: "104.16.27.34" };
  assert.notEqual(agent.getName(options), agent.getName({ ...options, registryAddress: "104.16.26.34" }));
  assert.notEqual(agent.getName(options), agent.getName({ ...options, host: "pypi.org" }));
}));
