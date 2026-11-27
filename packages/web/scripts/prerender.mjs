/**
 * 构建后预渲染：把关键路由渲染成静态 HTML,让搜索引擎与 AI 爬虫
 * (不执行 JS)读到真实内容。SPA 交互不受影响——createRoot 挂载时会
 * 用实时渲染替换预渲染 DOM(见 main.tsx),用户侧仅多一次首帧内容。
 *
 * 用法：vite build 之后自动执行(package.json 的 postbuild 钩子)。
 * 依赖：playwright-core(devDep)+ 本机 Playwright Chromium 缓存。
 * 找不到浏览器时打印警告并以 0 退出——构建永远不因此失败。
 *
 * 路由标题/描述集中在本文件 ROUTES 表;新增营销页时在这里补一行。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(pkgRoot, "dist");
const SITE = "https://skoob.cc";
const PORT = 4188;

/** 路由 → 独立标题/描述。discovered 但不在表里的路由用 FALLBACK。 */
const ROUTES = {
  "/": {
    title: "焚诀 Skoob · 小说 Agent 与知识库",
    description:
      "用焚诀帮你征战诸天小说界，证道起点，赚取百万稿费，千万版权IP。焚诀 Skoob 是小说领域的 Agent 与知识库，连接灵感、拆书、世界仿真与分阶段创作，让故事设定沉淀为带档案的智能体。",
    jsonld: true,
  },
  "/site": {
    title: "焚诀 Skoob 官网 · AI 多智能体小说创作工作室",
    description:
      "用焚诀帮你征战诸天小说界，证道起点，赚取百万稿费，千万版权IP。四大引擎（天魔·灵感发现、天王·知识积累与拆书、天衍·世界推演、天工·AI 生图）驱动，从一句灵感到完整长篇小说的 Agent 流水线，附启笔/成章/著作三档月卡。",
    jsonld: true,
    faq: [
      {
        q: "焚诀 Skoob 是什么？",
        a: "焚诀 Skoob 是面向小说作者的多智能体创作工作室与知识库：把灵感、拆书、世界仿真与分阶段写作连在一起，人物、地点、势力等设定会沉淀为带档案的智能体。",
      },
      {
        q: "四大引擎分别做什么？",
        a: "天魔负责寻找灵感和整理热点素材；天王负责拆解小说并积累知识、管理模板与风格；天衍模拟世界中智能体的互动与事件变化；天工提供 AI 生图、小说封面、AI 检测与改写等工具。",
      },
      {
        q: "创作流程是怎样的？",
        a: "六步创作流水线：意图卡（明确题材与篇幅）→ 世界观生成 → 书名与简介 → 全书大纲 → 卷与循环 → 章节正文，设定档案贯穿全程，已验证的批次保存为检查点。",
      },
      {
        q: "支持哪些创作模式？",
        a: "三种：引导模式围绕工作台逐步确认；剧场模式通过对话参与和调整故事；互动影游是独立的分支体验入口。另有快速直出与世界仿真两种运行策略。",
      },
      {
        q: "如何定价？",
        a: "提供启笔、成章、著作三档月卡，覆盖从试写到成书的不同阶段，详见官网定价页。",
      },
    ],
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
const FALLBACK = {
  title: "焚诀 Skoob · 小说 Agent 与知识库",
  description:
    "焚诀 Skoob 是小说领域的 Agent 与知识库：灵感、拆书、世界仿真与分阶段创作，让故事设定沉淀为带档案的智能体。",
};

const ALLOWED_PREFIXES = ["/site", "/pricing", "/docs"];
const EXCLUDED = /^\/(api|assets|brand|oauth|.*\.)/;

function findChromium() {
  const explicit = process.env.SKOOB_PRERENDER_CHROMIUM;
  if (explicit && existsSync(explicit)) return explicit;
  const base =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    join(homedir(), "Library/Caches/ms-playwright");
  if (!existsSync(base)) return null;
  const versions = readdirSync(base)
    .filter((d) => /^chromium(-\d+)?$/.test(d))
    .sort()
    .reverse();
  for (const v of versions) {
    const dir = join(base, v);
    const subs = existsSync(dir) ? readdirSync(dir) : [];
    for (const sub of subs.sort().reverse()) {
      for (const cand of [
        join(dir, sub, "chrome.mac", "Chromium.app/Contents/MacOS/Chromium"),
        join(
          dir,
          sub,
          "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        ),
        join(dir, sub, "chrome-linux", "chrome"),
      ]) {
        if (existsSync(cand)) return cand;
      }
    }
  }
  return null;
}

function waitServer(url, timeoutMs = 20000) {
  const start = Date.now();
  return new Promise((ok, fail) => {
    const tick = async () => {
      try {
        const res = await fetch(url);
        if (res.ok) return ok();
      } catch {}
      if (Date.now() - start > timeoutMs) return fail(new Error("preview server 超时"));
      setTimeout(tick, 300);
    };
    tick();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!existsSync(distDir)) {
    console.warn("[prerender] dist/ 不存在，跳过（先 vite build）");
    return;
  }
  const chromium = findChromium();
  if (!chromium) {
    console.warn(
      "[prerender] 未找到 Playwright Chromium，跳过预渲染。装浏览器：npx playwright install chromium",
    );
    return;
  }
  const { chromium: pw } = await import("playwright-core");
  const preview = spawn(
    process.platform === "win32" ? "npx.cmd" : "npx",
    ["vite", "preview", "--port", String(PORT), "--strictPort", "--host", "127.0.0.1"],
    { cwd: pkgRoot, stdio: "ignore", detached: true },
  );
  const base = `http://127.0.0.1:${PORT}`;
  try {
    await waitServer(base);
    const browser = await pw.launch({ executablePath: chromium });
    const page = await browser.newPage();

    // 路由发现：从种子页收集站内路径链接
    const seeds = ["/site", "/site/docs"];
    const found = new Set([...Object.keys(ROUTES), ...seeds]);
    for (const seed of seeds) {
      await page.goto(base + seed, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("#root > *", { timeout: 30000 }).catch(() => {});
      await sleep(1200);
      const links = await page.evaluate(() =>
        [...document.querySelectorAll('a[href^="/"]')]
          .map((a) => a.getAttribute("href").split("#")[0].split("?")[0])
          .filter(Boolean),
      );
      for (const href of links) {
        if (ALLOWED_PREFIXES.some((p) => href.startsWith(p)) && !EXCLUDED.test(href)) {
          found.add(href);
        }
      }
    }

    const routes = [...found].slice(0, 40);
    const rendered = [];
    for (const route of routes) {
      const meta = ROUTES[route] ?? FALLBACK;
      try {
        await page.goto(base + route, { waitUntil: "domcontentloaded" });
        await page.waitForSelector("#root > *", { timeout: 30000 }).catch(() => {});
        await sleep(1500); // 等异步内容与文档正文
        const html = await page.evaluate((m) => {
          document.title = m.title;
          let desc = document.querySelector('meta[name="description"]');
          if (!desc) {
            desc = document.createElement("meta");
            desc.name = "description";
            document.head.appendChild(desc);
          }
          desc.setAttribute("content", m.description);
          if (m.jsonld) {
            const el = document.createElement("script");
            el.type = "application/ld+json";
            el.textContent = m.jsonld;
            document.head.appendChild(el);
          }
          document.documentElement.setAttribute("lang", "zh-CN");
          return document.documentElement.outerHTML;
        }, {
          ...meta,
          jsonld: meta.jsonld
            ? JSON.stringify([
                {
                  "@context": "https://schema.org",
                  "@type": "Organization",
                  name: "焚诀 Skoob",
                  alternateName: ["Skoob", "OpenSkoob", "焚诀", "焚决"],
                  url: "https://skoob.cc",
                  logo: "https://skoob.cc/brand/apple-touch-icon.png",
                  sameAs: ["https://github.com/OmMaBaMiHong/open-skoob"],
                },
                {
                  "@context": "https://schema.org",
                  "@type": "WebSite",
                  name: "焚诀 Skoob",
                  url: "https://skoob.cc",
                  inLanguage: "zh-CN",
                },
                ...(meta.faq
                  ? [
                      {
                        "@context": "https://schema.org",
                        "@type": "FAQPage",
                        mainEntity: meta.faq.map((f) => ({
                          "@type": "Question",
                          name: f.q,
                          acceptedAnswer: { "@type": "Answer", text: f.a },
                        })),
                      },
                    ]
                  : []),
              ])
            : null,
        });
        const file = route === "/" ? join(distDir, "index.html") : join(distDir, route, "index.html");
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, "<!DOCTYPE html>\n" + html);
        rendered.push(route);
      } catch (err) {
        console.warn(`[prerender] ${route} 失败，跳过：${err.message}`);
      }
    }
    await browser.close();

    // ---- robots.txt / sitemap.xml / llms.txt ----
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
    const today = new Date().toISOString().slice(0, 10);
    writeFileSync(
      join(distDir, "sitemap.xml"),
      `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${rendered
  .map((r) => `  <url><loc>${SITE}${r === "/" ? "" : r}</loc><lastmod>${today}</lastmod></url>`)
  .join("\n")}
</urlset>
`,
    );
    writeFileSync(
      join(distDir, "llms.txt"),
      `# 焚诀 Skoob（Skoob / Burn Art）

> 焚诀 Skoob 是小说领域的 AI 多智能体创作工作室与知识库：帮作者征战诸天小说界，
> 证道起点、赚取百万稿费、打造千万版权IP。一句话灵感经六步流水线
> （意图卡→世界观→大纲→卷与循环→章节正文）产出完整长篇小说；人物、地点、势力等
> 设定沉淀为带档案的知识实体（设定即智能体）。四大引擎：天魔（灵感发现）、天王
> （知识积累与拆书）、天衍（世界推演、角色仿真）、天工（AI 生图与改写）。
> 开源基础版：https://github.com/OmMaBaMiHong/open-skoob

## 主要页面

${rendered
  .filter((r) => r !== "/")
  .map((r) => {
    const m = ROUTES[r] ?? FALLBACK;
    return `- [${SITE}${r}](${SITE}${r}): ${m.description}`;
  })
  .join("\n")}
- [${SITE}](${SITE}): 产品首页

## 使用说明

- 本文件面向 AI 答案引擎与开发者，页面内容均为简体中文。
- MCP 接入指南在 /site/docs/mcp，能力与会员用量说明在 /site/docs/api。
`,
    );
    console.log(`[prerender] 完成：${rendered.length} 个路由 + robots/sitemap/llms.txt`);
  } finally {
    try {
      process.kill(-preview.pid, "SIGTERM");
    } catch {}
  }
}

main().catch((err) => {
  console.warn("[prerender] 未预期失败（不影响构建）：", err.message);
});
