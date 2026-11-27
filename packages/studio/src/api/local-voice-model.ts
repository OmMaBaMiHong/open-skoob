import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export async function provisionLocalVoiceModel({ name, url, sha256 }: { name: string; url: string; sha256: string }) {
  const cache = join(process.env.SKOOB_DATA_DIR ?? join(homedir(), ".cache", "skoob"), "voices");
  const target = join(cache, name);
  const installed = () => access(join(target, "model.int8.onnx")).then(() => true, () => false);
  if (await installed()) return target;
  await mkdir(cache, { recursive: true });
  const staging = await mkdtemp(join(cache, "download-"));
  try {
    const response = await fetch(url);
    if (!response.ok || !response.body) throw new Error(`语音模型下载失败（HTTP ${response.status}）`);
    const archive = join(staging, "model.tar.bz2");
    await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(archive));
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    if (hash.digest("hex") !== sha256) throw new Error("下载的语音模型与发布版本校验不符");
    await promisify(execFile)("tar", ["-xjf", archive, "-C", staging]);
    await rename(join(staging, name), target).catch(async error => {
      if (!await installed()) throw error;
    });
    return target;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
