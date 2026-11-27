import { readFile } from "node:fs/promises";
import { serveDependencyResolver, runResolverCommand } from "./resolver-transport.mjs";

serveDependencyResolver("requirements.lock", async registry => {
  await runResolverCommand("/opt/runner-python/bin/python", ["/opt/runner/resolve-python.py", registry, "locked"]);
  // This reports the selection only. The controller retains the original lock.
  return readFile("/tmp/project/requirements.lock", "utf8");
});
