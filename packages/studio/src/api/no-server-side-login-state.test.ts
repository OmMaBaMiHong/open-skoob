/**
 * 后端不许持有「当前用户」。
 *
 * 这条守的是一个反复回来的错误：把登录态写进一个进程/机器级的地方
 * （`.skoob/client-auth.json`、RuntimeContext 里的身份缓存），然后各处去读它。
 * 单机自用时看不出问题；一旦两个人同时用，第二个人一登录，第一个人
 * 上传的书就记在了第二个人名下 —— 归属、会员、奖励全串。
 *
 * 正确的模型只有一个：**身份是每个请求的属性**。前端把 token 存在
 * localStorage，每次请求带上；后端 auth-context 解析，需要跨层的地方
 * 走 AsyncLocalStorage，谁都不落盘。
 */
import { describe, it, expect } from "vitest";
import { readFile, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const apiDir = dirname(fileURLToPath(import.meta.url));

async function sourceFiles(): Promise<ReadonlyArray<string>> {
  const walk = async (dir: string): Promise<string[]> => {
    const out: string[] = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) out.push(...await walk(p));
      else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) out.push(p);
    }
    return out;
  };
  return walk(apiDir);
}

/*
 * 曾经「一份全局 json 供所有人共用」的东西，现在各有归宿：
 *   client-auth.json    → 浏览器 localStorage（后端不持有登录态）
 *   secrets.json        → user_credential（加密，按人）
 *   factory-config.json → user_preference('factory')
 *   factory-tasks.json  → factory_task
 *   tianyan-preset.json → user_preference('tianyan')
 *   user-agent.json     → agent 表（origin='user-avatar'）
 *
 * 每一个都踩过同一个坑：单机自用看不出问题，两个人同用就串。
 */
const RETIRED_FILES = [
  "client-auth.json", "secrets.json",
  "factory-config.json", "factory-tasks.json",
  "tianyan-preset.json", "user-agent.json",
];

describe("后端不持有登录态", () => {
  it("没有任何非测试代码读写这些退休的全局文件", async () => {
    const offenders: string[] = [];
    for (const file of await sourceFiles()) {
      const text = await readFile(file, "utf-8");
      // 只看代码，不看注释 —— 注释里讲这段历史是有价值的。
      const code = text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
      for (const name of RETIRED_FILES) {
        if (code.includes(name)) offenders.push(`${file.slice(apiDir.length + 1)} → ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("身份解析只有一个入口：auth-context", async () => {
    // 别处再出现 `X-Skoob-User` 的直接解析，就说明又开了第二条认人的路。
    const offenders: string[] = [];
    for (const file of await sourceFiles()) {
      if (file.endsWith("auth-context.ts")) continue;
      const text = await readFile(file, "utf-8");
      if (/req\.header\(\s*["']x-skoob-user["']/iu.test(text)) {
        offenders.push(file.slice(apiDir.length + 1));
      }
    }
    expect(offenders).toEqual([]);
  });
});

/**
 * 模型配置只写库，不写 skoob.json。
 *
 * 之前这块只做了一半：user_model_config 表和 /account/models 接口都建好了，
 * **却没有任何代码去读它**——表 0 行，配置实际还是从 skoob.json 走，
 * 全局一份。三条保存路径（services/config、model-overrides、default-model）
 * 都在往文件里写。现在它们连同另外三条（import-env、cover/config、删服务商）
 * 一起走 saveModels 收口——写库，并且校验模型属不属于那家服务商。
 *
 * skoob.json 从此是**只读的平台默认**（新用户还没配时看到的东西）。
 * 唯一还写它的是 configSource——那是部署级开关（这台服务从哪儿读配置），
 * 不是个人设置。
 */
describe("模型配置写库不写文件", () => {
  /*
   * 从「都调 saveUserModelConfig」升级成「都走 saveModels」：
   * 后来发现光写库还不够——六条写入路径里只有一条校验了「模型属不属于这家
   * 服务商」，另外五条照样能存进 deepseek + agnes-2.5-pro 这种打不通的组合。
   * 现在统一走收口层（见 model-config-write.ts 和它的守卫测试）。
   */
  it("保存路径都走带校验的收口，并且认人", async () => {
    const text = await readFile(join(apiDir, "server.ts"), "utf-8");
    for (const route of [
      'app.put("/api/v1/services/config"',
      'app.put("/api/v1/project/model-overrides"',
      'app.put("/api/v1/project/default-model"',
    ]) {
      const at = text.indexOf(route);
      expect(at, `找不到路由 ${route}`).toBeGreaterThan(0);
      const nextRoute = text.indexOf('\n  app.', at + route.length);
      const body = text.slice(at, nextRoute === -1 ? undefined : nextRoute);
      expect(body, `${route} 没走带校验的收口`).toContain("saveModels(");
      expect(body, `${route} 要认人`).toContain("identityOf(c)");
    }
  });

  it("消费端真的读了用户配置 —— 不是建了表没人用", async () => {
    const effective = await readFile(
      join(apiDir, "..", "..", "..", "core", "src", "utils", "effective-llm-config.ts"),
      "utf-8",
    ).catch(() => "");
    // 空字符串说明路径变了，那也该有人来更新这条断言
    expect(effective.length).toBeGreaterThan(0);
    expect(effective).toContain("effectiveModelConfig()");
  });
});
