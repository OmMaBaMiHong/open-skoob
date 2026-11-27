/**
 * 存量修复：把「模型和服务商对不上」的那些行挑出来。
 *
 * ── 这个问题是怎么进来的 ──
 *
 * 设置页里模型是按服务商卡片分组显示的，但点击时只回传了模型 id，上层拿
 * **当前默认服务商**去配。于是在「Env LLM」的列表里点 agnes-2.5-pro，
 * 存下来是「deepseek + agnes-2.5-pro」。请求打到 api.deepseek.com，人家回
 * 「支持的模型是 deepseek-v4-*」——而这句话用户看不到，表现是「角色不说话」。
 *
 * 前端已经改成带着服务商一起存，保存接口也会对着上游清单校验。这个脚本
 * 处理的是**改之前就已经存进去的**那些行。
 *
 * ── 只报不改，除非明确指定 ──
 *
 * 该改成什么是用户的选择（换模型，还是换服务商），脚本不替他决定。
 * 默认只列出问题；`--set-model <model>` 才真的写。
 *
 * 用法：
 *   npm run models:repair                          # 只体检
 *   npm run models:repair -- --user 1 --set-model deepseek-v4-pro
 */
import { query, readUserModelConfig, saveUserModelConfig } from "../packages/core/dist/db/index.js";
import { checkModelRoute } from "../packages/core/dist/index.js";

const args = process.argv.slice(2);
const only = args[args.indexOf("--user") + 1];
const setModel = args.includes("--set-model") ? args[args.indexOf("--set-model") + 1] : null;

const rows = await query<{ user_id: string }>(
  `SELECT user_id FROM user_model_config${only && !only.startsWith("--") ? " WHERE user_id = $1" : ""}`,
  only && !only.startsWith("--") ? [only] : [],
);

if (rows.length === 0) {
  console.log("user_model_config 里没有行。");
  process.exit(0);
}

let bad = 0;
for (const { user_id } of rows) {
  const cfg = await readUserModelConfig(user_id);
  if (!cfg?.serviceKey) continue;

  /** 一行里所有「模型 + 它要走哪家」的组合。 */
  const pairs: Array<{ label: string; service: string; model: string }> = [];
  if (cfg.defaultModel) pairs.push({ label: "默认模型", service: cfg.serviceKey, model: cfg.defaultModel });
  if (cfg.bulkModel) pairs.push({ label: "批量档", service: cfg.serviceKey, model: cfg.bulkModel });
  for (const [purpose, value] of Object.entries(cfg.overrides ?? {})) {
    // 对象形态自带服务商，那是对的形状；裸字符串走默认服务商。
    const model = typeof value === "string" ? value : (value as { model?: string })?.model;
    const service = typeof value === "string" ? cfg.serviceKey : (value as { service?: string })?.service ?? cfg.serviceKey;
    if (model && service) pairs.push({ label: `路由 ${purpose}`, service, model });
  }

  console.log(`\n── 用户 ${user_id}（服务商 ${cfg.serviceKey}）`);
  for (const p of pairs) {
    const check = await checkModelRoute(p.service, p.model);
    if (check.ok) {
      console.log(`   ✅ ${p.label.padEnd(14)} ${p.service} / ${p.model}`);
    } else {
      bad++;
      console.log(`   ❌ ${p.label.padEnd(14)} ${p.service} / ${p.model}`);
      console.log(`      ${check.message}`);
    }
  }

  if (setModel && only === user_id) {
    const check = await checkModelRoute(cfg.serviceKey, setModel);
    if (!check.ok) {
      console.error(`\n拒绝写入：${check.message}`);
      process.exit(1);
    }
    await saveUserModelConfig(user_id, { defaultModel: setModel });
    console.log(`\n已把用户 ${user_id} 的默认模型改成 ${cfg.serviceKey} / ${setModel}。`);
  }
}

if (!setModel) {
  console.log(bad === 0
    ? "\n没有对不上的组合。"
    : `\n共 ${bad} 处对不上。改法是你的选择——在设置页里点一次那个模型（服务商会跟着切），`
      + "或者 --user <id> --set-model <model> 指定。");
}
process.exit(0);
