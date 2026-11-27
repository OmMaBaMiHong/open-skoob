// 一次性 e2e：进程内直跑 generateConfiguredCover，验证图生图换皮链路
// （deepseek 简报 → pickCoverReference → restyle 提示词 → Agnes img2img → 成品）。
// 用法：npx tsx scripts/e2e-restyle-cover.mts "<书名>" "<题材>" "<一句话简介>"
import { writeFileSync, readFileSync } from "node:fs";

for (const line of readFileSync("/Users/wade/work-space/skoob/.env", "utf8").split("\n")) {
  const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}

const root = "/Users/wade/work-space/skoob";
const [title = "星渊旅人", genre = "科幻", synopsis = "一名背负长弓的年轻旅人坠入星渊，在悬浮的破碎岛屿间寻找回家的星门。"] = process.argv.slice(2);

const { generateConfiguredCover } = await import("../src/api/cover-generation.js");
const { loadCoverConfig } = await import("../src/api/cover-strategies.js");
const { installCredentialResolver } = await import("../src/api/credential-adapter.js");

installCredentialResolver();

const config = await loadCoverConfig();
if (!config) throw new Error("平台封面策略未配置");
console.log("image service:", config.platformImage.service, config.platformImage.model);
console.log("text service:", config.platformText.service, config.platformText.model);

const result = await generateConfiguredCover(root, { title, genre, synopsis }, {
  config,
  platform: true,
  onStage: stage => console.log("stage:", stage),
});

writeFileSync("/tmp/cover-analysis/gen/e2e-restyle-poster.png", result.poster);
console.log("restyle:", result.restyle);
console.log("prompt:", result.prompt.slice(0, 400).replace(/\n/g, " | "));
console.log("saved -> /tmp/cover-analysis/gen/e2e-restyle-poster.png");
process.exit(0);
