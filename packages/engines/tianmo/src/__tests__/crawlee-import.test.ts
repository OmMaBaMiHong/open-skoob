import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("imports the static HTML source without opening a browser proxy listener", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--import", "tsx", "--input-type=module", "--eval", `
      import { Server } from "node:net";
      import { createRequire } from "node:module";
      const servers = [];
      const listen = Server.prototype.listen;
      // Unref'ed proxy servers are omitted from _getActiveHandles(). Keep their
      // actual Server objects while allowing the real listen call to execute.
      Server.prototype.listen = function (...args) {
        servers.push(this);
        return listen.apply(this, args);
      };
      await import(process.argv[1]);
      await new Promise(resolve => setImmediate(resolve));
      const listeners = servers.filter(server => server.listening)
        .map(server => server.address());
      const browserPoolLoaded = Object.keys(createRequire(import.meta.url).cache)
        .some(path => path.includes("/@crawlee/browser-pool/"));
      process.stdout.write(JSON.stringify({ listeners, browserPoolLoaded }), () => process.exit(0));
    `,
    new URL("../sources/crawlee.ts", import.meta.url).href,
  ], { timeout: 15_000 });

  expect(JSON.parse(stdout)).toEqual({ listeners: [], browserPoolLoaded: false });
});
