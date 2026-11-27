// 生成 src/styles/client-shell.css：把源文件里的 `$` 换成重复三次的壳类名。
// 客户端壳的旧样式常有五层类名（如 .ch-home.create-home--desktop .create-workspace .desk-composer .cp-input），
// 重复类名能稳定压过它们，又不必用 !important 或 id。改样式请改 client-shell.src.css 后运行：
//   node packages/web/scripts/build-client-shell.mjs
import { readFileSync, writeFileSync } from "node:fs";
const dir = new URL("../src/styles/", import.meta.url);
const prefix = ".app-layout--desktop.app-layout--desktop.app-layout--desktop";
const src = readFileSync(new URL("client-shell.src.css", dir), "utf8");
// 只替换选择器里的 $（注释里的说明字符保留）
const out = src.replace(/\/\*[\s\S]*?\*\/|\$/g, m => (m === "$" ? prefix : m));
writeFileSync(new URL("client-shell.css", dir), "/* 生成文件，勿手改：见 client-shell.src.css 与 scripts/build-client-shell.mjs */\n" + out);
