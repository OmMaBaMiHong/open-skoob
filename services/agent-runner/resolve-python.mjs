import { readFile } from "node:fs/promises";
import { serveDependencyResolver, runResolverCommand } from "./resolver-transport.mjs";

serveDependencyResolver("requirements.txt", async registry => {
  await runResolverCommand("/opt/runner-python/bin/python", ["/opt/runner/resolve-python.py", registry]);
  return readFile("/tmp/project/requirements.lock", "utf8");
});
