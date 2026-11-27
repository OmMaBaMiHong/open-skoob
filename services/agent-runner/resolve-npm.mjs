import { readFile } from "node:fs/promises";
import { serveDependencyResolver, runResolverCommand } from "./resolver-transport.mjs";

serveDependencyResolver("package.json", async registry => {
  await runResolverCommand("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", "--fetch-retries=0", "--fetch-timeout=20000",
    "--cache=/tmp/cache", "--userconfig=/tmp/empty.npmrc", "--globalconfig=/dev/null", `--registry=${registry}`]);
  return readFile("/tmp/project/package-lock.json", "utf8");
});
