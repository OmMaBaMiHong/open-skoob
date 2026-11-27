import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { parseEnv } from "node:util";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
const execute = promisify(execFile);

/** Optional developer-owned SSH transport for private storage endpoints.
 * Uses the developer's existing SSH identity; no database port is published. */
export async function openDataSourceTunnel(raw: string, root: string): Promise<() => Promise<void>> {
  const profile = parseEnv(raw);
  const target = profile.SKOOB_DATA_SOURCE_SSH_TARGET;
  if (!target) return async () => {};
  const forwards = JSON.parse(profile.SKOOB_DATA_SOURCE_SSH_FORWARDS || "[]") as string[];
  const directory = join(root, ".skoob/data-sources");
  await mkdir(directory, { recursive: true });
  const socket = join(directory, `ssh-${process.pid}.sock`);
  await execute("ssh", ["-fNT", "-M", "-S", socket, "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes",
    "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
    ...forwards.flatMap(forward => ["-L", forward]), target]);
  const closeArgs = ["-S", socket, "-O", "exit", target];
  // The API shutdown can exit before a child process's asynchronous exit event.
  // Close only our control master while the parent is still alive.
  const closeOnExit = () => {
    try { execFileSync("ssh", closeArgs, { timeout: 2000, stdio: "ignore" }); } catch { /* Already closed. */ }
  };
  process.once("exit", closeOnExit);
  return async () => {
    await execute("ssh", closeArgs).catch(() => undefined);
    process.removeListener("exit", closeOnExit);
  };
}
