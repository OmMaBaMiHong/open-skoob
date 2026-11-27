/**
 * 一次性搬运：把 `skoob.json` 里当前生效的模型配置导入某个用户名下。
 *
 * 模型配置（服务商、默认模型、批量档、模型路由、自建端点）此前全在
 * skoob.json 里——全局一份，A 改一次默认模型，B 正在跑的创作跟着换。
 * 现在按人存 user_model_config，这个脚本把已经配好的那份归属到具体的人。
 *
 * 只搬**用户自己加的**服务端点（custom:*）：平台预置的那几家仍随 skoob.json
 * 走，不必每个人的行里都抄一份——那样平台加一家新服务商，已有用户都看不到。
 *
 * 文件不动：它从此是只读的平台默认，新用户还没配时看到的就是它。
 *
 * 用法：npm run models:import -- <userId> [--dry]
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { saveUserModelConfig, readUser } from "../packages/core/dist/db/index.js";

const args = process.argv.slice(2);
const userId = args.find((a) => !a.startsWith("--"));
const dry = args.includes("--dry");

if (!userId) {
  console.error("用法：npm run models:import -- <userId> [--dry]");
  process.exit(1);
}

const user = await readUser(userId).catch(() => null);
if (!user) {
  console.error(`app_user 里没有 id=${userId}。先登录一次让账号同步进来。`);
  process.exit(1);
}

interface ServiceEntry {
  service?: string; name?: string; baseUrl?: string;
  temperature?: number; maxTokens?: number;
  apiFormat?: "chat" | "responses"; stream?: boolean;
}

const raw = JSON.parse(
  await readFile(join(process.cwd(), "skoob.json"), "utf-8"),
) as {
  llm?: {
    service?: string; defaultModel?: string; model?: string; bulkModel?: string;
    services?: ServiceEntry[];
    cover?: { service?: string; model?: string };
  };
  modelOverrides?: Record<string, unknown>;
};

const llm = raw.llm ?? {};
const serviceKey = llm.service?.trim() || null;
const defaultModel = (llm.defaultModel || llm.model)?.trim() || null;
const bulkModel = llm.bulkModel?.trim() || null;

/** 只要自己加的 custom:*，平台预置的不抄。 */
const userServices = (llm.services ?? []).filter((e) => e.service === "custom" && e.name);

/*
 * 模型路由。llm.cover 也并进来当作 `image` 用途——它们本来就是同一个问题
 * （"生图用哪个模型/哪家服务"），分两处配会让人配了一处以为全配了。
 */
const overrides: Record<string, unknown> = { ...(raw.modelOverrides ?? {}) };
if (llm.cover?.service && !overrides.image) {
  overrides.image = {
    ...(llm.cover.model ? { model: llm.cover.model } : {}),
    service: llm.cover.service,
  };
}

console.log(`${dry ? "[试运行] " : ""}导入到 ${user.email || user.username || userId}：`);
console.log(`  默认服务商 : ${serviceKey ?? "(无)"}`);
console.log(`  默认模型   : ${defaultModel ?? "(无)"}`);
console.log(`  批量档     : ${bulkModel ?? "(无)"}`);
console.log(`  自建端点   : ${userServices.length} 个${userServices.length ? `（${userServices.map((e) => e.name).join("、")}）` : ""}`);
console.log(`  模型路由   : ${Object.keys(overrides).length} 条`);
for (const [purpose, value] of Object.entries(overrides)) {
  console.log(`      ${purpose} → ${typeof value === "string" ? value : JSON.stringify(value)}`);
}

if (dry) {
  console.log("\n加 --dry 只看不改。去掉它才会真的写。");
  process.exit(0);
}

await saveUserModelConfig(userId, {
  serviceKey, defaultModel, bulkModel,
  overrides: overrides as Record<string, string>,
  services: userServices as never,
});
console.log("\n已导入。skoob.json 不动——它从此是只读的平台默认。");
process.exit(0);
