import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function publishDirectory(stage, dist) {
  mkdirSync(dist, { recursive: true });
  const entries = readdirSync(stage, { withFileTypes: true });
  const expected = new Set(entries.map(entry => entry.name));
  for (const name of readdirSync(dist)) {
    if (!expected.has(name)) rmSync(join(dist, name), { recursive: true, force: true });
  }
  for (const entry of entries) {
    const source = join(stage, entry.name);
    const target = join(dist, entry.name);
    const current = lstatSync(target, { throwIfNoEntry: false });
    if (current && current.isDirectory() !== entry.isDirectory()) rmSync(target, { recursive: true });
    if (entry.isDirectory()) {
      publishDirectory(source, target);
      continue;
    }
    if (entry.isSymbolicLink() && current?.isSymbolicLink() && readlinkSync(source) === readlinkSync(target)) continue;
    if (entry.isFile() && current?.isFile() && readFileSync(source).equals(readFileSync(target))) continue;
    renameSync(source, target);
  }
}

export function verifyPackageBuild(cwd, config, assets) {
  // A sibling of dist produces the same relative paths in source and declaration maps.
  const stage = mkdtempSync(join(cwd, ".verify-dist-"));
  const dist = join(cwd, "dist");
  try {
    const require = createRequire(join(cwd, "package.json"));
    const commands = [[require.resolve("typescript/bin/tsc"), "-p", config, "--outDir", stage]];
    if (assets) commands.push([assets, stage]);
    for (const args of commands) {
      const result = spawnSync(process.execPath, args, { cwd, stdio: "inherit" });
      if (result.error) throw result.error;
      if (result.status !== 0) return result.status ?? 1;
    }

    publishDirectory(stage, dist);
    return 0;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = verifyPackageBuild(process.cwd(), process.argv[2], process.argv[3]);
}
