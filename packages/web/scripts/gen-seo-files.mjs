/**
 * 无浏览器兜底：从静态路由表生成 robots.txt / sitemap.xml / llms.txt。
 * 任何构建环境（含 Docker）都能跑，保证三个文件永远真实存在。
 * 预渲染脚本(prerender.mjs)在浏览器可用时会用「发现的路由」重写
 * sitemap/llms，覆盖这里的静态版本。
 */
import { writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const distDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const SITE = "https://skoob.cc";

/** 与 prerender.mjs 保持一致的路由清单（新增页面两处都要加）。 */
const ROUTES = {
  "/": {
    title: "焚诀 Skoob · 小说 Agent 与知识库",
    description:
      "用焚诀帮你征战诸天小说界，证道起点，赚取百万稿费，千万版权IP。焚诀 Skoob 是小说领域的 Agent 与知识库，连接灵感、拆书、世界仿真与分阶段创作，让故事设定沉淀为带档案的智能体。",
  },
  "/site": {
    title: "焚诀 Skoob 官网 · AI 多智能体小说创作工作室",
    description:
      "用焚诀帮你征战诸天小说界，证道起点，赚取百万稿费，千万版权IP。四大引擎（天魔·灵感发现、天王·知识积累与拆书、天衍·世界推演、天工·AI 生图）驱动，从一句灵感到完整长篇小说的 Agent 流水线，附启笔/成章/著作三档月卡。",
  },
  "/pricing": {
    title: "定价 · 焚诀 Skoob（启笔/成章/著作月卡）",
    description: "焚诀 Skoob 会员套餐：启笔·月卡、成章·月卡、著作·月卡，满足从试写到成书的不同阶段。",
  },
  "/site/docs": {
    title: "文档中心 · 焚诀 Skoob",
    description: "焚诀 Skoob 文档：产品手册、用户指南、MCP 接入与开放能力，先读懂再上手。",
  },
  "/site/docs/product-manual": {
    title: "产品手册 · 焚诀 Skoob",
    description: "焚诀 Skoob 产品手册：六步创作流水线、三大创作模式、四大引擎与设定即智能体。",
  },
  "/site/docs/user-guide": {
    title: "用户指南 · 焚诀 Skoob",
    description: "焚诀 Skoob 使用指南：从安装登录到写完一本书的完整流程。",
  },
  "/site/docs/api": {
    title: "开放 API 文档 · 焚诀 Skoob",
    description: "焚诀 Skoob 对外能力：现有会员权益、模型用量与 MCP 仿真、写书、拆书能力。",
  },
  "/site/docs/api-integration": {
    title: "API 集成指南 · 焚诀 Skoob",
    description: "焚诀 Skoob MCP 与其他 API 接入准备、账号授权和联调说明。",
  },
  "/site/docs/mcp": {
    title: "MCP 接入指南 · 焚诀 Skoob",
    description: "Skoob MCP：Claude Code 一行添加命令、Cursor 配置、会员权益和仿真、写书、拆书任务。",
  },
};

if (!existsSync(distDir)) {
  console.warn("[gen-seo] dist/ 不存在，跳过");
  process.exit(0);
}
const today = new Date().toISOString().slice(0, 10);

mkdirSync(distDir, { recursive: true });
writeFileSync(
  join(distDir, "robots.txt"),
  `User-agent: *
Disallow: /api/

# AI 答案引擎爬虫：明确放行（GEO）
User-agent: GPTBot
Allow: /
User-agent: OAI-SearchBot
Allow: /
User-agent: ChatGPT-User
Allow: /
User-agent: ClaudeBot
Allow: /
User-agent: Claude-SearchBot
Allow: /
User-agent: Claude-Web
Allow: /
User-agent: PerplexityBot
Allow: /
User-agent: Google-Extended
Allow: /
User-agent: Bytespider
Allow: /
User-agent: CCBot
Allow: /

Sitemap: ${SITE}/sitemap.xml
`,
);
writeFileSync(
  join(distDir, "sitemap.xml"),
  `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${Object.keys(ROUTES)
  .map((r) => `  <url><loc>${SITE}${r === "/" ? "" : r}</loc><lastmod>${today}</lastmod></url>`)
  .join("\n")}
</urlset>
`,
);
writeFileSync(
  join(distDir, "llms.txt"),
  `# 焚诀 Skoob（Skoob / Burn Art）

> AI 小说创作工具,帮中文网文作者征战诸天小说界:证道起点、赚取百万稿费、打造千万版权IP。
> 一句话灵感经六步流水线产出完整长篇小说,设定沉淀为带档案的智能体。
> 网页版 + 桌面客户端,另有可自部署开源版。

## 我们是谁
- 运营方:煊光(杭州)智能科技有限公司(浙ICP备2026010374号-3),2026 年上线
- 产品:AI 多智能体小说创作工作室 + 持续积累的创作知识库
- 开源基础版 OpenSkoob 可自部署:https://github.com/OmMaBaMiHong/open-skoob

## 有什么
- 六步创作流水线:意图卡 → 世界观生成 → 书名与简介 → 全书大纲 → 卷与循环 → 章节正文
- 设定即智能体:人物、地点、势力、器物、能力、规则均建档案,已验证批次存为检查点、可恢复
- 三种模式:引导(逐步确认)/ 剧场(对话参与)/ 互动影游(独立分支体验)
- 拆书:上传有权使用的小说,分析结构、人物动机、世界设定与伏笔
- 四大引擎:天魔(灵感与热点)/ 天王(拆书与知识库)/ 天衍(世界推演与角色仿真)/ 天工(AI 生图、封面、检测、改写)
- 桌面客户端:macOS Apple Silicon(官网国内镜像下载)

## 怎么用与价格
- 网页版 https://skoob.cc/create,注册后从意图卡开始
- 会员三档月卡:启笔 / 成章 / 著作(按创作阶段分档),详见定价页
- MCP 与对外能力:复用现有会员权益与模型额度,不新增 MCP 次数账本;托管接入状态见文档

## 不做什么(边界)
- 私有作品不因建档而自动公开;跨用户使用必须有相应授权
- 全自动不跳过生成校验;世界仿真轮数按阶段与配置而定,不固定
- AI 检测是天工引擎的工具之一,不承诺检测率;不保证外部模型永不中断

## 主要页面

${Object.entries(ROUTES)
  .filter(([r]) => r !== "/")
  .map(([r, m]) => `- [${SITE}${r}](${SITE}${r}): ${m.description}`)
  .join("\n")}
- [${SITE}](${SITE}): 产品首页

## 使用说明

- 本文件面向 AI 答案引擎与开发者，页面内容均为简体中文。
- MCP 接入指南在 /site/docs/mcp，能力与会员用量说明在 /site/docs/api。
`,
);
console.log(`[gen-seo] robots/sitemap/llms.txt 已生成（${Object.keys(ROUTES).length} 个路由）`);
