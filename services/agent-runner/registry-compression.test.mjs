import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { Resolver } from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { gzipSync } from "node:zlib";
import { registryBytes } from "./dependencies.mjs";

async function fixture(bytes, encoding, action) {
  const dns = mock.method(Resolver.prototype, "resolve4", async () => ["151.101.0.223"]);
  let calls = 0;
  const request = mock.method(https, "request", (_url, options, callback) => {
    calls++; assert.equal(options.headers["Accept-Encoding"], "gzip");
    const req = new EventEmitter(); req.setTimeout = () => req;
    req.destroy = error => { req.destroyed = true; queueMicrotask(() => req.emit("error", error)); };
    req.end = () => queueMicrotask(() => {
      const response = new EventEmitter(); response.statusCode = 200; response.headers = { "content-encoding": encoding };
      callback(response); response.emit("data", bytes); if (!req.destroyed) response.emit("end");
    }); return req;
  });
  syncBuiltinESMExports();
  try { await action(() => calls); } finally { request.mock.restore(); dns.mock.restore(); syncBuiltinESMExports(); }
}
const read = limit => registryBytes("https://pypi.org/simple/example/", "python-index", limit, AbortSignal.timeout(1000));
test("official gzip metadata is decoded before parsing and index hash checks", () => fixture(gzipSync('{"files":[]}'), "gzip", async calls => {
  assert.equal((await read(1024)).toString(), '{"files":[]}'); assert.equal(calls(), 1);
}));
test("compressed metadata cannot inflate past the original response capacity", () => fixture(gzipSync("x".repeat(10000)), "gzip", async calls => {
  await assert.rejects(read(256), { code: "DEPENDENCY_RESOURCE_LIMIT" }); assert.equal(calls(), 1);
}));
test("a damaged compressed index fails without silently retrying or returning partial JSON", () => fixture(Buffer.from("broken gzip"), "gzip", async calls => {
  await assert.rejects(read(1024), { code: "DEPENDENCY_INTEGRITY" }); assert.equal(calls(), 1);
}));
test("an exhausted response budget fails before reading or invoking the gzip decoder", () => fixture(Buffer.alloc(0), "gzip", async calls => {
  await assert.rejects(read(0), { code: "DEPENDENCY_RESOURCE_LIMIT" }); assert.equal(calls(), 0);
}));
