/**
 * 把 src 里的非 TS 资源拷进 dist。
 *
 * 为什么不直接 `cp -r src/x dist/x`：tsc 已经在 dist 下建好同名目录时，
 * cp 的语义会从「建目录再拷内容」变成「把源目录整个塞进去」，落成
 * dist/x/x/*。@skoob/core 就是这么把拆书词表弄丢的——加载器按硬编码路径
 * 找不到文件，跑到一半抛异常，整条拆书链中断。
 *
 * 这个目录现在只有 .sql，所以老写法碰巧是对的；只要哪天有人往里加一个 .ts，
 * tsc 就会先把目录建出来，同一个 bug 原样重演。这里提前堵死，并在拷完核对。
 */
import { cp, mkdir, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const output = process.argv[2] ?? join(root, "dist");
const ASSET_DIRS = ["wonderwall/social_platform/schema"];
const isSource = (path) => /\.(ts|tsx|mts|cts)$/.test(path);

const missing = [];
for (const rel of ASSET_DIRS) {
  const from = join(root, "src", rel);
  const dest = join(output, rel);
  await mkdir(dest, { recursive: true });
  await cp(from, dest, { recursive: true, filter: (src) => !isSource(src) });

  for (const entry of await readdir(from, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = relative(from, join(entry.parentPath, entry.name));
    if (isSource(file) || existsSync(join(dest, file))) continue;
    missing.push(join(rel, file));
  }
}

if (missing.length > 0) {
  console.error(`构建缺资源，这些文件没进 dist：\n  ${missing.join("\n  ")}`);
  process.exit(1);
}
