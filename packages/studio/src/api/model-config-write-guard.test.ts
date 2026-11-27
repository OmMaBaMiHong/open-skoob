/**
 * 守卫：写模型配置**只能**走 saveModelConfigChecked。
 *
 * 校验一旦分散到各个路由，就会像它当初那样只挂在其中一条上——另外五条照样
 * 能存进「deepseek + agnes-2.5-pro」这种打不通的组合，而这类组合的表现是
 * 「角色不说话」，从现象根本查不到配置上去。
 *
 * 所以这条测试盯的不是某个行为，而是**这个约束有没有被绕过**：路由文件里
 * 直接调 saveUserModelConfig 就算绕过。
 */
import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

/** 会响应用户请求、因而必须过校验的文件。 */
const ROUTE_FILES = ["server.ts", "credential-routes.ts"];

describe("模型配置的写入收口", () => {
  it("路由文件里不直接调 saveUserModelConfig", async () => {
    for (const file of ROUTE_FILES) {
      const source = await readFile(join(here, file), "utf-8");
      const calls = source.match(/\bsaveUserModelConfig\s*\(/gu) ?? [];
      expect(
        calls.length,
        `${file} 里有 ${calls.length} 处直接调 saveUserModelConfig。`
        + "写模型配置要走 saveModelConfigChecked——它会校验模型属不属于那家服务商。",
      ).toBe(0);
    }
  });

  it("收口层自己当然要调（否则上面那条就成了摆设）", async () => {
    const source = await readFile(join(here, "model-config-write.ts"), "utf-8");
    expect(source).toContain("saveUserModelConfig(");
    expect(source).toContain("checkModelRoute(");
  });
});
