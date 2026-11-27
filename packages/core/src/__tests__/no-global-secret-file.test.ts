/**
 * 不许再有「一份全局文件装着所有人的东西」。
 *
 * `.skoob/secrets.json` 是这样来的：单机自用时，把 key 写进一个文件最省事。
 * 做平台之后它就是一个洞——A 配的 key，B 登录后照样拿去烧，而那是 A 的钱。
 * 同类的还有 `skoob.json` 里的 `llm.services` / `defaultModel`：A 改一次，
 * B 正在跑的创作跟着换模型。
 *
 * 这两件事都已经改成按用户存库（user_credential / user_model_config）。
 * 下面两条守着它不被"顺手"改回去：
 *   1. 没有任何非测试代码读写 secrets.json；
 *   2. getServiceApiKey 有身份时不回落环境变量——回落等于让这个人白用了
 *      平台的 key，而且账记不到他头上。这一条最容易被当成"体验优化"删掉。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { readFile, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getServiceApiKey } from "../llm/secrets.js";
import { stubCredentials, clearCredentials } from "./helpers/stub-credentials.js";

const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..");

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await sourceFiles(p));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

afterEach(() => {
  clearCredentials();
  vi.unstubAllEnvs();
});

describe("不许有全局密钥文件", () => {
  /*
   * 这批文件都曾经是「一份全局 json 供所有人共用」，现在各有归宿：
   *   secrets.json        → user_credential（加密）
   *   client-auth.json    → 浏览器 localStorage（后端不持有登录态）
   *   factory-config.json → user_preference('factory')
   *   factory-tasks.json  → factory_task
   *   tianyan-preset.json → user_preference('tianyan')
   *   user-agent.json     → agent 表（origin='user-avatar'）
   */
  const RETIRED_FILES = [
    "secrets.json", "client-auth.json",
    "factory-config.json", "factory-tasks.json",
    "tianyan-preset.json", "user-agent.json",
  ];

  it("没有任何非测试代码读写这些退休的全局文件", async () => {
    const offenders: string[] = [];
    for (const file of await sourceFiles(srcDir)) {
      const text = await readFile(file, "utf-8");
      // 只看代码，不看注释——注释里讲这段历史是有价值的。
      const code = text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
      for (const name of RETIRED_FILES) {
        if (code.includes(name)) offenders.push(`${file.slice(srcDir.length + 1)} → ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("有身份但没配这家服务商时，不拿环境变量里的平台 key 顶上", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "sk-platform");
    stubCredentials({ moonshot: "sk-mine" });
    await expect(getServiceApiKey(undefined, "deepseek")).resolves.toBeNull();
  });
});
