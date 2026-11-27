// Fixed image transport. Only the selected manifest enters this container;
// bounded registry responses cross stdin/stdout without external networking.
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";

export function serveDependencyResolver(fileName, resolveLock, maxManifestBytes = 1024 * 1024) {
  const pending = new Map(); let sequence = 0; let started = false; let buffer = "";
  const send = value => process.stdout.write(JSON.stringify(value) + "\n");
  process.stdin.setEncoding("utf8");
  process.stdin.on("end", () => process.exit(1));
  process.stdin.on("data", data => {
    buffer += data;
    if (Buffer.byteLength(buffer) > 48 * 1024 * 1024) process.exit(1);
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      let message; try { message = JSON.parse(line); } catch { process.exit(1); }
      if (!started) { started = true; void resolve(message).catch(error => { send({ type: "error", message: String(error.message).slice(0, 65536) }); process.stdout.end(() => process.exit(1)); }); }
      else {
        const response = pending.get(message.id); if (!response) process.exit(1);
        pending.delete(message.id);
        response.writeHead(message.ok ? 200 : 502, { "Content-Type": message.contentType ?? "application/json" });
        response.end(message.ok ? Buffer.from(message.data, "base64") : '{"error":"Registry request rejected"}');
      }
    }
  });
  async function resolve(input) {
    if (input.type !== "manifest" || typeof input.manifest !== "string" || Buffer.byteLength(input.manifest) > maxManifestBytes) throw new Error("Invalid manifest");
    await mkdir("/tmp/project"); await mkdir("/tmp/home");
    await writeFile(`/tmp/project/${fileName}`, input.manifest); await writeFile("/tmp/empty.npmrc", "");
    const server = createServer((request, response) => {
      if (request.method !== "GET" || pending.size >= 8) { response.writeHead(405); response.end(); return; }
      const id = ++sequence; pending.set(id, response); send({ type: "registry", id, path: request.url });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const lock = await resolveLock(`http://127.0.0.1:${server.address().port}`);
    if (typeof lock !== "string" || Buffer.byteLength(lock) > 8 * 1024 * 1024) throw new Error("Lock too large");
    send({ type: "lock", lock }); process.stdout.end(() => process.exit(0));
  }
}
export async function runResolverCommand(command, args) {
  const child = spawn(command, args, { cwd: "/tmp/project", env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp/home", PIP_CONFIG_FILE: "/dev/null" }, stdio: ["ignore", "pipe", "pipe"] });
  let output = Buffer.alloc(0);
  for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => { output = Buffer.concat([output, bytes]).subarray(0, 65536); });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  if (code !== 0) throw new Error(output.toString("utf8") || `Dependency resolver exited with ${code}`);
}
