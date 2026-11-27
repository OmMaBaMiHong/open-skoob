import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const flags = process.env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f")
  ?? process.env.RUSTFLAGS?.split(/\s+/u).filter(Boolean) ?? [];
for (const [path, replacement] of [[homedir(), "/user"], [repo, "/source"]]) {
  for (const prefix of new Set([path, path.replaceAll("\\", "/")])) {
    flags.push(`--remap-path-prefix=${prefix}=${replacement}`);
  }
}
const result = spawnSync(process.platform === "win32" ? "pnpm.cmd" : "pnpm", ["exec", "tauri", "build", ...process.argv.slice(2)], {
  cwd: resolve(repo, "packages/desktop"), stdio: "inherit", shell: process.platform === "win32",
  env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") },
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
