/**
 * key 的取用顺序，以及它**没有**的那一档。
 *
 * 从前这里测的是 `.skoob/secrets.json` 的读写：一个明文文件，装着这台机器上
 * 所有人的 key。做平台时那就是「A 配的 key，B 登录后拿去烧」。文件和读写
 * 函数都删了，这个用例文件现在守的是替代方案的三条规则：
 *
 *   1. 有身份 → 用他自己的 key；
 *   2. 有身份但没配 → **null，不回落环境变量**。环境变量里那把是平台的，
 *      用了就是平台替他付钱，而且账还记不到人头上；
 *   3. 没身份（CLI / 离线脚本 / 单测）→ 才读环境变量。
 *
 * 第 2 条是最容易被"顺手优化"掉的一条，所以单独立一个用例钉住。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { getServiceApiKey, envVarNameForService } from "../llm/secrets.js";
import { setCredentialResolver } from "../llm/credential-port.js";
import { stubCredentials, clearCredentials } from "./helpers/stub-credentials.js";

afterEach(() => {
  clearCredentials();
  vi.unstubAllEnvs();
});

describe("getServiceApiKey", () => {
  it("有身份且配过 → 用他自己的 key", async () => {
    stubCredentials({ deepseek: "sk-mine" });
    await expect(getServiceApiKey(undefined, "deepseek")).resolves.toBe("sk-mine");
  });

  it("有身份但没配这家 → null，**不**回落环境变量", async () => {
    // 回落就等于让这个人白用了平台的 key，而且账记不到他头上。
    vi.stubEnv("DEEPSEEK_API_KEY", "sk-platform");
    stubCredentials({ moonshot: "sk-mine" });
    await expect(getServiceApiKey(undefined, "deepseek")).resolves.toBeNull();
  });

  it("没有身份 → 读环境变量（CLI / 离线脚本这条路）", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "sk-env");
    await expect(getServiceApiKey(undefined, "deepseek")).resolves.toBe("sk-env");
  });

  it("没有身份且没有环境变量 → null", async () => {
    // 显式清掉：开发机的 .env 里有平台 key，不清就测不到「没有」这一路。
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    await expect(getServiceApiKey(undefined, "deepseek")).resolves.toBeNull();
  });

  it("装了解析器但**没有调用者**（服务启动/后台任务）→ 仍读环境变量", async () => {
    /*
     * 这条是真踩过的坑：服务启动时解析器已经装上了，但那一刻没有任何请求。
     * 早先按「装没装解析器」判断，于是启动路径拿不到 key，服务直接起不来：
     *   Failed to start studio: Studio LLM API key not set.
     * 启动、后台工厂、定时任务本来就是平台自己在跑，用平台的 key 是对的。
     */
    vi.stubEnv("DEEPSEEK_API_KEY", "sk-platform");
    setCredentialResolver({
      hasIdentity: () => false,
      apiKey: async () => null,
    });
    await expect(getServiceApiKey(undefined, "deepseek")).resolves.toBe("sk-platform");
  });

  it("custom:* 服务商也能走环境变量", async () => {
    vi.stubEnv("CUSTOM_ENV_LLM_API_KEY", "sk-custom");
    await expect(getServiceApiKey(undefined, "custom:Env LLM")).resolves.toBe("sk-custom");
  });
});

describe("envVarNameForService", () => {
  it("非字母数字一律变下划线并大写", () => {
    expect(envVarNameForService("deepseek")).toBe("DEEPSEEK_API_KEY");
    expect(envVarNameForService("custom:Env LLM")).toBe("CUSTOM_ENV_LLM_API_KEY");
    expect(envVarNameForService("cover:kkaiapi")).toBe("COVER_KKAIAPI_API_KEY");
  });
});
