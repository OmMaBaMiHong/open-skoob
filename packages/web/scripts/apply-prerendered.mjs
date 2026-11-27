/**
 * 构建期合并预渲染快照(容器内也可运行,纯 Node 无浏览器依赖)。
 *
 * 背景:预渲染需要无头浏览器,Docker 构建容器里没有(且按部署规范
 * 刻意不装 apt 工具链),所以容器内的 pnpm build 只产出 SPA 空壳 +
 * gen-seo 的 robots/sitemap/llms.txt。本脚本把仓库里提交的
 * prerendered/ 快照(本地跑 postbuild 刷新后提交)合并进 dist:
 *
 * - 预渲染 HTML 里的 /assets/index-<hash>.js|css 引用会被改写为
 *   本次构建 dist/index.html 的最新资源名(内容哈希变了也能对上)
 * - robots.txt / sitemap.xml / llms.txt 以 dist 里 gen-seo 生成的
 *   新鲜版本为准(快照版仅在 dist 缺失时补位)
 *
 * 因此:任何人从 master 构建镜像,都会自动带上 SEO 静态层;
 * web 内容变化后,本地跑一次 postbuild 并提交刷新的快照即可。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(pkgRoot, "dist");
const snapDir = join(pkgRoot, "prerendered");

if (!existsSync(distDir)) {
  console.warn("[apply-prerendered] dist/ 不存在,跳过");
  process.exit(0);
}
if (!existsSync(snapDir)) {
  console.warn("[apply-prerendered] 无 prerendered/ 快照,跳过");
  process.exit(0);
}

// 1. 从新鲜 dist/index.html 提取本次构建的 assets 名单
const freshIndex = readFileSync(join(distDir, "index.html"), "utf8");
const freshAssets = [...freshIndex.matchAll(/\/assets\/[A-Za-z0-9._-]+\.(?:js|css)/g)].map(
  (m) => m[0],
);
if (freshAssets.length === 0) {
  console.warn("[apply-prerendered] 未在 dist/index.html 找到 assets 引用,跳过改写");
}

// 2. 遍历快照 HTML:把旧的 /assets/index-*.js|css 引用替换为新鲜资源名
//    (按出现顺序一一对应:js 对 js、css 对 css;数量不符则保守跳过该文件)
function rewriteAssets(html, fresh) {
  const refs = [...html.matchAll(/\/assets\/[A-Za-z0-9._-]+\.(?:js|css)/g)].map((m) => m[0]);
  if (refs.length === 0) return html;
  const freshJs = fresh.filter((f) => f.endsWith(".js"));
  const freshCss = fresh.filter((f) => f.endsWith(".css"));
  const oldJs = refs.filter((r) => r.endsWith(".js"));
  const oldCss = refs.filter((r) => r.endsWith(".css"));
  if (oldJs.length !== freshJs.length || oldCss.length !== freshCss.length) {
    return html; // 数量不一致说明结构变化,保守不改
  }
  let out = html;
  for (let i = 0; i < oldJs.length; i++) out = out.replace(oldJs[i], freshJs[i]);
  for (let i = 0; i < oldCss.length; i++) out = out.replace(oldCss[i], freshCss[i]);
  return out;
}

let merged = 0;
function mergeHtml(relPath) {
  const src = join(snapDir, relPath);
  if (!existsSync(src)) return;
  let html = readFileSync(src, "utf8");
  if (freshAssets.length > 0) html = rewriteAssets(html, freshAssets);
  const out = join(distDir, relPath);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, html);
  merged += 1;
}

function walkHtml(relDir) {
  const abs = join(snapDir, relDir);
  if (!existsSync(abs)) return;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walkHtml(rel);
    else if (entry.name.endsWith(".html")) mergeHtml(rel);
  }
}
walkHtml("");

// 3. 纯文本资产:始终以快照为准覆盖(容器内构建 gen-seo 不运行,
//    快照由本地 postbuild 刷新后随仓库提交,内容保持新鲜)
for (const f of ["robots.txt", "sitemap.xml", "llms.txt"]) {
  const src = join(snapDir, f);
  if (existsSync(src)) copyFileSync(src, join(distDir, f));
}

console.log(`[apply-prerendered] 合并完成:${merged} 个预渲染页面`);
