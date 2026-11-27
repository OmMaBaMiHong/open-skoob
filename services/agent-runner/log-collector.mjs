import { createServer } from "node:net";
import { open, writeFile, rename, statfs, access } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { CAPTURE_ROOT, LOG_LIMIT_BYTES, LOG_VOLUME_BYTES, LOG_FRAME_BYTES } from "./capture-protocol.mjs";

// Runs only in the holder. The execution container sees this volume read-only;
// its one output connection can append frames, never rewrite files or seal them.
const fs = await statfs(CAPTURE_ROOT);
if (fs.type !== 0x01021994 || fs.blocks * fs.bsize !== LOG_VOLUME_BYTES || fs.files > 256) throw new Error("Invalid capture filesystem limits");
const files = { stdout: await open(`${CAPTURE_ROOT}/stdout.log`, "wx", 0o600), stderr: await open(`${CAPTURE_ROOT}/stderr.log`, "wx", 0o600) };
const state = { version: 1, connected: false, closed: false, finished: false, sealed: false, complete: false, limitExceeded: false,
  limitBytes: LOG_LIMIT_BYTES, stdoutBytes: 0, stderrBytes: 0, error: null };
async function persist() {
  await writeFile(`${CAPTURE_ROOT}/manifest.tmp`, JSON.stringify(state), { mode: 0o600 });
  await rename(`${CAPTURE_ROOT}/manifest.tmp`, `${CAPTURE_ROOT}/manifest.json`);
}
let queue = Promise.resolve(); let buffer = Buffer.alloc(0); let currentSocket; let sealing = false;
function enqueue(action) { queue = queue.catch(() => undefined).then(action); return queue; }
async function fail(code) { state.error ??= code; currentSocket?.destroy(); await persist(); }
const server = createServer(socket => {
  if (state.connected || state.sealed) { socket.destroy(); return; }
  state.connected = true; currentSocket = socket;
  enqueue(persist);
  socket.on("data", chunk => {
    socket.pause();
    enqueue(async () => {
      if (state.error || state.limitExceeded) return;
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 5) {
        const stream = buffer[0]; const length = buffer.readUInt32BE(1);
        if (![0, 1, 2].includes(stream) || length > LOG_FRAME_BYTES || (stream === 0 && length !== 0) || state.finished) return fail("LOG_CAPTURE_PROTOCOL");
        if (buffer.length < length + 5) break;
        if (stream === 0) state.finished = true;
        else {
          const name = stream === 1 ? "stdout" : "stderr";
          const remaining = Math.max(0, LOG_LIMIT_BYTES - state.stdoutBytes - state.stderrBytes);
          const take = Math.min(length, remaining);
          if (take) { await files[name].writeFile(buffer.subarray(5, 5 + take)); state[`${name}Bytes`] += take; }
          if (take < length) { state.limitExceeded = true; socket.destroy(); await persist(); buffer = Buffer.alloc(0); return; }
        }
        buffer = buffer.subarray(length + 5);
      }
    }).catch(() => { state.error ??= "LOG_CAPTURE_WRITE_FAILED"; socket.destroy(); }).finally(() => { if (!socket.destroyed) socket.resume(); });
  });
  socket.on("error", () => { state.error ??= "LOG_CAPTURE_CONNECTION"; });
  socket.on("close", () => enqueue(async () => {
    state.closed = true;
    if (buffer.length && !state.limitExceeded) state.error ??= "LOG_CAPTURE_PROTOCOL";
    await persist();
  }));
});
await persist();
await new Promise((resolve, reject) => { server.once("error", reject); server.listen(`${CAPTURE_ROOT}/socket`, resolve); });

// Only a host helper can create seal.request after Docker confirms the execution
// namespace stopped. EOF alone is insufficient evidence of complete capture.
setInterval(() => {
  if (sealing || state.sealed) return;
  void access(`${CAPTURE_ROOT}/seal.request`).then(() => {
    if (sealing) return; sealing = true;
    return enqueue(async () => {
      if (state.connected && !state.closed) { sealing = false; return; }
      for (const file of Object.values(files)) { await file.sync(); await file.close(); }
      for (const name of ["stdout", "stderr"]) {
        const hash = createHash("sha256"); for await (const bytes of createReadStream(`${CAPTURE_ROOT}/${name}.log`)) hash.update(bytes);
        state[`${name}Sha256`] = hash.digest("hex");
      }
      state.complete = state.connected && state.closed && state.finished && !state.limitExceeded && !state.error;
      state.sealed = true; await persist();
    });
  }).catch(error => { if (error.code !== "ENOENT") { state.error ??= "LOG_CAPTURE_SEAL_FAILED"; sealing = false; } });
}, 25);
