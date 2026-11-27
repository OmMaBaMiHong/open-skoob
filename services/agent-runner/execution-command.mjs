import { createConnection } from "node:net";
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { once } from "node:events";
import { CAPTURE_MOUNT, LOG_FRAME_BYTES } from "./capture-protocol.mjs";

// Connect before spawning code, so the holder can accept exactly one append-only
// stream. The child has no writable mount to the archive or its completion flag.
const socket = createConnection(`${CAPTURE_MOUNT}/socket`);
let child;
let finishing = false;
const fail = () => { child?.kill("SIGKILL"); process.exit(125); };
socket.on("error", fail);
socket.on("close", () => { if (!finishing) fail(); });
await once(socket, "connect");
function send(stream, bytes) {
  const frame = Buffer.allocUnsafe(5 + bytes.length); frame[0] = stream; frame.writeUInt32BE(bytes.length, 1); bytes.copy(frame, 5);
  return new Promise((resolve, reject) => socket.write(frame, error => error ? reject(error) : resolve()));
}
try {
  process.on("SIGTERM", () => child?.kill("SIGTERM"));
  const run = async (command, args) => {
    child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] }); child.on("error", fail);
    const closed = new Promise(resolve => child.once("close", (code, signal) => resolve(code ?? (128 + (constants.signals[signal] ?? 1)))));
    const forward = async (source, stream) => {
      for await (const chunk of source) for (let at = 0; at < chunk.length; at += LOG_FRAME_BYTES) await send(stream, chunk.subarray(at, at + LOG_FRAME_BYTES));
    };
    await Promise.all([forward(child.stdout, 1), forward(child.stderr, 2)]);
    return closed;
  };
  const installed = await run(process.execPath, ["/opt/runner/install-dependencies.mjs"]);
  const code = installed === 0 ? await run("/bin/sh", ["-lc", process.argv[2]]) : installed;
  await send(0, Buffer.alloc(0));
  finishing = true;
  socket.end(); await once(socket, "close"); process.exit(code);
} catch { fail(); }
