/**
 * 把 src 里的非 TS 资源（Skill、词表、迁移脚本）拷进 dist。
 *
 * 为什么不直接 `cp -R src/x dist/x`：tsc 已经在 dist 下建好同名目录时，
 * cp 的语义会从「建目录再拷内容」变成「把源目录整个塞进去」，落成
 * dist/x/x/。src 里只要多出一个 .ts，这个目录的拷贝方式就静悄悄地换了一种含义
 * —— 拆书归一词表就是这么丢过一次的：加载器按硬编码路径找文件，跑到一半抛
 * 「词表缺失」，整条拆书链中断。（那份 MD 已于 2026-09-23 并入库，不再按路径加载，
 * 但这条教训对其余 .md/.sql 资源照样成立。）
 *
 * 所以这里做两件事：
 *   1. 按文件递归复制，目录存不存在结果都一样；
 *   2. 拷完逐个核对 —— src 里的每个非 TS 文件，都要在 dist 同样的相对路径上。
 *      差一个就让构建失败，而不是等运行时才炸。
 */
import { cp, mkdir, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const output = process.argv[2] ?? join(root, "dist");

/**
 * 运行时按 `import.meta.url` 相对寻址的资源目录 —— 少一个都是线上事故。
 * 新增这类目录时记得加进来（src 下放了 .md/.sql 又被代码按路径读的，都算）。
 */
const ASSET_DIRS = [
  "creation-loop/skills",
  "tianwang/skills",
  "tianwang/lexicon",
  "tianwang/third-party",
  "agents/skills",
  "db/migrations",
];

/** .ts 由 tsc 负责产出，别把源码也拷进 dist。 */
const isSource = (path) => /\.(ts|tsx|mts|cts)$/.test(path);

/** 递归列出目录下的文件，返回相对 dir 的路径。 */
async function listFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    out.push(relative(dir, join(entry.parentPath, entry.name)));
  }
  return out;
}

const decoder = "db/migrations/218/convert-legacy.mjs";
const missing = [];

for (const rel of ASSET_DIRS) {
  const from = join(root, "src", rel);
  const dest = join(output, rel);

  await mkdir(dest, { recursive: true });
  await cp(from, dest, { recursive: true, filter: (src) => !isSource(src) && src !== join(root, "src", decoder) });

  for (const file of await listFiles(from)) {
    if (isSource(file) || join(rel, file) === decoder) continue;
    if (!existsSync(join(dest, file))) missing.push(join(rel, file));
  }
}

if (missing.length > 0) {
  console.error(`构建缺资源，这些文件没进 dist：\n  ${missing.join("\n  ")}`);
  process.exit(1);
}


// Ship the historical file-format reader by itself. The removed Pi execution
// engine and model integrations remain outside the runtime dependency set.
const { build } = await import("esbuild");
await build({
  entryPoints: [join(root, "src", decoder)], outfile: join(output, decoder),
  bundle: true, platform: "node", format: "esm", target: "node24", legalComments: "eof",
});
