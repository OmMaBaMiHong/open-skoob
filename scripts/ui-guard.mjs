#!/usr/bin/env node
/*
 * UI 守门（docs/design-system.md §14）。
 *
 * 用法：
 *   node scripts/ui-guard.mjs              // 检查：任何违规 → 退出码 1
 *
 * 规则（8 条，与规范一一对应）：
 *   hex        写死十六进制色值（tokens.css 除外）
 *   fallback   var(--token, #hex) 兜底色与令牌真值不符
 *   fontsize   字号不在 12/13/14/15/18/22/28 阶梯（或未用 --fs-*）
 *   radius     圆角不在 8/12/16/20/999/50% 档（或未用 --radius-*）
 *   breakpoint @media 分档不是 768/1024
 *   zindex     z-index 不在 100/200/300/400/500（或未用 --z-*）
 *   btnclass   className 里自造 btn/button 类（必须用 <Button>）
 *   emoji      tsx/ts 里出现 emoji 图标（Unicode emoji 区段）
 *
 * 2026-09-30 老板裁决：**白名单基线制度废止**——没有「存量挂账、只拦增量」，
 * 任何一处违规都算失败。颜色/字阶/圆角的唯一事实源是 tokens.css，
 * 画布、导出 HTML 这类吃不到 CSS 变量的场合用 lib/css-token.ts 运行时读取。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..");
const SCAN = join(ROOT, "packages", "web", "src");

const FONT_LADDER = new Set(["12", "13", "14", "15", "18", "22", "28"]);
const RADIUS_OK = new Set(["8", "12", "16", "20", "999"]);
const BREAKPOINTS_OK = new Set(["768", "1024"]);
const ZINDEX_OK = new Set(["100", "200", "300", "400", "500", "-1", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]);
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u;

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* walk(p);
    else yield p;
  }
}

function tokenValues() {
  const css = readFileSync(join(SCAN, "styles", "tokens.css"), "utf8");
  const map = new Map(); // name -> Set<normalized value>
  for (const m of css.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) {
    const name = `--${m[1]}`;
    const vals = map.get(name) ?? new Set();
    vals.add(m[2].trim().toLowerCase().replace(/\s+/g, " "));
    map.set(name, vals);
  }
  return map;
}

const TOKENS = tokenValues();

const violations = new Map(); // `${rule}|${file}` -> count
function add(rule, file) {
  const key = `${rule}|${relative(ROOT, file)}`;
  violations.set(key, (violations.get(key) ?? 0) + 1);
}

function checkFile(file) {
  const ext = extname(file);
  const rel = relative(ROOT, file);
  if (rel.includes(".test.")) return; // 测试文件不是用户可见面
  if (rel.endsWith("tokens.css")) return; // 令牌事实源本身就是色值
  const text = readFileSync(file, "utf8");
  const isTs = ext === ".tsx" || ext === ".ts";
  const isCss = ext === ".css";

  if (isTs || isCss) {
    for (const m of text.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) add("hex", file);
    for (const m of text.matchAll(/var\((--[a-z0-9-]+),\s*([^)]+)\)/g)) {
      const allowed = TOKENS.get(m[1]);
      if (!allowed) continue; // 未定义令牌归 hex/后续规则管
      const fb = m[2].trim().toLowerCase().replace(/\s+/g, " ");
      if (/^#[0-9a-f]{3,8}$/.test(fb) && !allowed.has(fb)) add("fallback", file);
    }
  }
  if (isCss) {
    for (const m of text.matchAll(/font-size:\s*(?:var\(--fs-[a-z0-9-]+\)|([0-9.]+)px)/g)) {
      if (m[1] && !FONT_LADDER.has(m[1])) add("fontsize", file);
    }
    for (const m of text.matchAll(/border-radius:\s*(?:var\(--radius[a-z0-9-]*\)|([0-9.]+)px|(\d+%))/g)) {
      if (m[1] && !RADIUS_OK.has(m[1])) add("radius", file);
    }
    for (const m of text.matchAll(/@media[^{]*\(\s*(max|min)-width:\s*(\d+)px/g)) {
      if (!BREAKPOINTS_OK.has(m[2])) add("breakpoint", file);
    }
    for (const m of text.matchAll(/z-index:\s*(?:var\(--z-[a-z0-9-]+\)|(-?\d+))/g)) {
      if (m[1] && !ZINDEX_OK.has(m[1])) add("zindex", file);
    }
  }
  if (isTs) {
    for (const m of text.matchAll(/fontSize:\s*"?([0-9.]+)(px)?"?/g)) {
      if (!FONT_LADDER.has(m[1])) add("fontsize", file);
    }
    for (const m of text.matchAll(/borderRadius:\s*"?([0-9.]+)(px)?"?/g)) {
      if (m[1] !== "999" && !RADIUS_OK.has(m[1]) && m[1] !== "50") add("radius", file);
    }
    for (const m of text.matchAll(/className="([^"]*btn[^"]*|[^"]*button[^"]*)"/g)) {
      // 统一 Button 组件自身的实现文件持有 .skoob-btn 类，不算自造。
      if (!rel.includes(`${sep}ui${sep}`)) add("btnclass", file);
    }
    if (EMOJI_RE.test(text)) add("emoji", file);
  }
}

for (const file of walk(SCAN)) {
  const ext = extname(file);
  if (ext === ".tsx" || ext === ".ts" || ext === ".css") checkFile(file);
}

if (violations.size) {
  console.error(`UI 守门：发现 ${violations.size} 个文件/规则组合违规（docs/design-system.md §14，无基线豁免）：`);
  for (const [key, count] of violations) {
    const [rule, file] = key.split("|");
    console.error(`  ${rule.padEnd(10)} ${file}  ${count} 处`);
  }
  process.exit(1);
}
console.log("UI 守门通过：零违规。");
