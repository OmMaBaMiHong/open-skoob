import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { prepareBrainstormPreview } from "@skoob/core";

export function brainstormPreviewUrl<T extends string | null | undefined>(value: T): T | string {
  if (!value) return value;
  const url = new URL(value, "https://skoob.cc");
  url.searchParams.set("variant", "preview-v1");
  return url.pathname + url.search;
}

const pending = new Map<string, Promise<Buffer>>();
export async function brainstormImageResponse(request: Request, root: string, original: Uint8Array, immutable: boolean): Promise<Response> {
  const hash = createHash("sha256").update("preview-v1:").update(original).digest("hex");
  const headers = { "Content-Type": "image/webp", "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "public, no-cache", ETag: `"${hash}"` };
  const validators = (request.headers.get("if-none-match") ?? "").split(",").map(s => s.trim().replace(/^W\//, ""));
  if (validators.includes(headers.ETag) || validators.includes("*")) return new Response(null, { status: 304, headers });
  const directory = join(root, ".cache", "brainstorm-preview");
  const path = join(directory, `${hash}.webp`);
  let task = pending.get(path);
  if (!task) {
    task = (async () => {
      try { return await readFile(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const output = await prepareBrainstormPreview(original);
      await mkdir(directory, { recursive: true });
      const temporary = `${path}.${randomUUID()}.tmp`;
      await writeFile(temporary, output); await rename(temporary, path);
      return output;
    })().finally(() => pending.delete(path));
    pending.set(path, task);
  }
  return new Response(Buffer.from(await task), { headers });
}
