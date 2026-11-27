/**
 * 用户凭证的五条真相：
 *   1. 落库是密文 —— 直接 SELECT 那一列，不能出现明文（这是整件事的理由）；
 *   2. 一人一服务商只有一把在用的 key，重配是**替换**不是并存；
 *   3. 吊销保留行（status='revoked'），因为平台代开的 key 还得凭 upstream_id
 *      去上游作废——本地删干净就等于漏了一把还活着的钥匙；
 *   4. 张三查不到李四的 key —— 这条不测，等于没做隔离；
 *   5. 模型选择是**局部更新**：只改批量模型不该顺手清空 overrides。
 *
 * 需要 SKOOB_DATABASE_URL；缺了整体跳过。
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll } from "vitest";
import { readFile } from "node:fs/promises";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import {
  putUserCredential, listUserCredentials, revokeUserCredential,
  resolveApiKey, resolveAllApiKeys,
  readUserModelConfig, saveUserModelConfig, removeUserService,
} from "../db/credential-store.js";
import { query } from "../db/pool.js";
import { saveBook, readBook } from "../db/book-store.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

beforeAll(async () => {
  if (!hasCatalogDatabase) return;
  // 加密密钥：用例自带一把，不依赖开发机的 .env。
  process.env.SKOOB_SECRET_KEY = Buffer.alloc(32, 7).toString("base64");
  pg = await createPgCatalogSchema("credential");
}, 60_000);
beforeEach(async () => { if (hasCatalogDatabase) await pg.truncateAll(); });
afterAll(async () => { if (pg) await pg.cleanup(); });

const KEY = "sk-live-abcdefghijklmnop";

describeDb("用户凭证", () => {
  it("删除服务清理本人的路由、默认选择和书籍旧绑定，保留书稿状态及其他用户", async () => {
    for (const userId of ["u1", "u2"]) {
      await putUserCredential({ userId, serviceKey: "custom:old", apiKey: KEY });
      await saveUserModelConfig(userId, { serviceKey: "custom:old", defaultModel: "old", bulkModel: "old",
        services: [{ service: "custom", name: "old" }, { service: "gaotk" }],
        overrides: { writer: "old", auditor: { service: "custom:old", model: "old" }, planner: { service: "gaotk", model: "keep" } } });
      await saveBook({ id: userId, title: userId, creationLoop: { service: "custom:old", model: "old", loopId: "keep-loop", status: "failed", strategy: "fast" } }, userId);
    }
    await removeUserService("u1", "custom:old");
    expect(await resolveApiKey("u1", "custom:old")).toBeNull();
    expect(await readUserModelConfig("u1")).toMatchObject({ serviceKey: null, defaultModel: null, bulkModel: null,
      services: [{ service: "gaotk" }], overrides: { planner: { service: "gaotk", model: "keep" } } });
    expect((await readBook("u1"))?.config.creationLoop).toEqual({ loopId: "keep-loop", status: "failed", strategy: "fast" });
    expect((await readBook("u2"))?.config.creationLoop).toHaveProperty("service", "custom:old");
    expect(await resolveApiKey("u2", "custom:old")).toBe(KEY);
  });

  it("删除非默认服务不改当前全局默认及其字符串路由", async () => {
    await saveUserModelConfig("u1", { serviceKey: "gaotk", defaultModel: "keep", overrides: { writer: "keep", auditor: { service: "custom:old", model: "old" } } });
    await removeUserService("u1", "custom:old");
    expect(await readUserModelConfig("u1")).toMatchObject({ serviceKey: "gaotk", defaultModel: "keep", overrides: { writer: "keep" } });
  });

  it("迁移清除旧书模型绑定且幂等，保留完整创作配置", async () => {
    const retained = { loopId: "workflow-existing", status: "failed", strategy: "fast", instruction: "保留创作方向" };
    await saveBook({ id: "legacy", title: "原书", creationLoop: { ...retained, service: "custom:old", model: "old" } }, "u1");
    await saveBook({ id: "no-loop", title: "没有创作流程" }, "u1");
    const sql = await readFile(new URL("../db/migrations/097_creation_user_default_model.sql", import.meta.url), "utf8");
    await query(sql);
    await query(sql);
    expect((await readBook("legacy"))?.config).toMatchObject({ title: "原书", creationLoop: retained });
    expect((await readBook("legacy"))?.config.creationLoop).toEqual(retained);
    expect((await readBook("no-loop"))?.config).not.toHaveProperty("creationLoop");
  });

  it("落库是密文：那一列里找不到明文", async () => {
    await putUserCredential({ userId: "u1", serviceKey: "deepseek", apiKey: KEY });
    const rows = await query<{ api_key_cipher: Buffer }>(
      "SELECT api_key_cipher FROM user_credential WHERE user_id = $1", ["u1"],
    );
    const stored = rows[0]!.api_key_cipher.toString("utf-8");
    expect(stored).not.toContain(KEY);
    expect(stored).not.toContain("sk-live");
    // 但取得回来 —— 加密不是单向散列
    await expect(resolveApiKey("u1", "deepseek")).resolves.toBe(KEY);
  });

  it("列表只带后四位，任何读接口都拿不到明文", async () => {
    await putUserCredential({ userId: "u1", serviceKey: "deepseek", apiKey: KEY });
    const [credential] = await listUserCredentials("u1");
    expect(credential!.last4).toBe("mnop");
    expect(JSON.stringify(credential)).not.toContain(KEY);
  });

  it("同一服务商重配 = 替换，不是并存", async () => {
    await putUserCredential({ userId: "u1", serviceKey: "deepseek", apiKey: KEY });
    await putUserCredential({ userId: "u1", serviceKey: "deepseek", apiKey: "sk-live-99998888" });
    expect(await listUserCredentials("u1")).toHaveLength(1);
    await expect(resolveApiKey("u1", "deepseek")).resolves.toBe("sk-live-99998888");
  });

  it("张三查不到李四的 key", async () => {
    await putUserCredential({ userId: "u1", serviceKey: "deepseek", apiKey: KEY });
    await expect(resolveApiKey("u2", "deepseek")).resolves.toBeNull();
    expect(await listUserCredentials("u2")).toEqual([]);
    expect(await resolveAllApiKeys("u2")).toEqual({});
  });

  it("吊销：查不到了，但行还在（平台代开的要凭 upstream_id 去上游作废）", async () => {
    await putUserCredential({
      userId: "u1", serviceKey: "gaotk", apiKey: KEY,
      source: "platform", upstreamId: "upstream-42",
    });
    const revoked = await revokeUserCredential("u1", "gaotk");
    expect(revoked).toMatchObject({ source: "platform", upstreamId: "upstream-42" });
    await expect(resolveApiKey("u1", "gaotk")).resolves.toBeNull();
    expect(await listUserCredentials("u1")).toEqual([]);

    const kept = await query<{ status: string }>(
      "SELECT status FROM user_credential WHERE user_id = $1 AND service_key = $2", ["u1", "gaotk"],
    );
    expect(kept[0]!.status).toBe("revoked");
  });

  it("吊销过还能重新配 —— 部分唯一索引不该挡住这件事", async () => {
    await putUserCredential({ userId: "u1", serviceKey: "deepseek", apiKey: KEY });
    await revokeUserCredential("u1", "deepseek");
    await expect(
      putUserCredential({ userId: "u1", serviceKey: "deepseek", apiKey: "sk-live-77776666" }),
    ).resolves.toMatchObject({ serviceKey: "deepseek" });
  });

  it("过期的 key 取不出来", async () => {
    await putUserCredential({
      userId: "u1", serviceKey: "deepseek", apiKey: KEY,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    await expect(resolveApiKey("u1", "deepseek")).resolves.toBeNull();
  });

  it("换了 SKOOB_SECRET_KEY：解不开就当没配，不抛也不返回垃圾", async () => {
    await putUserCredential({ userId: "u1", serviceKey: "deepseek", apiKey: KEY });
    const original = process.env.SKOOB_SECRET_KEY;
    process.env.SKOOB_SECRET_KEY = Buffer.alloc(32, 9).toString("base64");
    try {
      await expect(resolveApiKey("u1", "deepseek")).resolves.toBeNull();
      expect(await resolveAllApiKeys("u1")).toEqual({});
    } finally {
      process.env.SKOOB_SECRET_KEY = original;
    }
  });
});

describeDb("用户模型选择", () => {
  it("没配过 → 全空，不是报错", async () => {
    await expect(readUserModelConfig("u1")).resolves.toMatchObject({
      serviceKey: null, defaultModel: null, overrides: {}, services: [],
    });
  });

  it("局部更新：只改批量模型不清空 overrides", async () => {
    await saveUserModelConfig("u1", {
      serviceKey: "deepseek", defaultModel: "deepseek-v4-pro",
      overrides: { "deai-scorer": "deepseek-v4-pro" },
    });
    await saveUserModelConfig("u1", { bulkModel: "deepseek-v4-flash" });

    await expect(readUserModelConfig("u1")).resolves.toMatchObject({
      serviceKey: "deepseek",
      defaultModel: "deepseek-v4-pro",
      bulkModel: "deepseek-v4-flash",
      overrides: { "deai-scorer": "deepseek-v4-pro" },
    });
  });

  it("张三的模型选择不影响李四", async () => {
    await saveUserModelConfig("u1", { defaultModel: "deepseek-v4-pro" });
    await expect(readUserModelConfig("u2")).resolves.toMatchObject({ defaultModel: null });
  });
});

/*
 * 「没带这个字段」和「把它清空」是两件事。
 *
 * 原来两者都变成 SQL 里的 null 再被 COALESCE 吃掉，于是字段一旦设过就再也
 * 清不掉——删掉当前默认服务商时想连模型一起清，结果留下一个指向已删服务商的
 * 值，下次调用打不通还看不出为什么。
 */
describe("saveUserModelConfig 的清空语义", () => {
  it("不带这个字段 = 保持原样", async () => {
    await saveUserModelConfig("clear-1", { serviceKey: "deepseek", defaultModel: "deepseek-v4-pro" });
    const after = await saveUserModelConfig("clear-1", { bulkModel: "deepseek-v4-flash" });
    expect(after.serviceKey).toBe("deepseek");
    expect(after.defaultModel).toBe("deepseek-v4-pro");
    expect(after.bulkModel).toBe("deepseek-v4-flash");
  });

  it("显式传 null = 清空", async () => {
    await saveUserModelConfig("clear-2", { serviceKey: "deepseek", defaultModel: "deepseek-v4-pro" });
    const after = await saveUserModelConfig("clear-2", { serviceKey: null, defaultModel: null });
    expect(after.serviceKey).toBeNull();
    expect(after.defaultModel).toBeNull();
  });

  it("清空一个不影响另一个", async () => {
    await saveUserModelConfig("clear-3", {
      serviceKey: "deepseek", defaultModel: "deepseek-v4-pro", bulkModel: "deepseek-v4-flash",
    });
    const after = await saveUserModelConfig("clear-3", { serviceKey: null });
    expect(after.serviceKey).toBeNull();
    expect(after.defaultModel).toBe("deepseek-v4-pro");
    expect(after.bulkModel).toBe("deepseek-v4-flash");
  });

  it("空数组/空对象是真的清空，不是「没带」", async () => {
    await saveUserModelConfig("clear-4", {
      services: [{ service: "custom", name: "A" }],
      overrides: { image: { model: "m", service: "s" } },
    });
    const after = await saveUserModelConfig("clear-4", { services: [], overrides: {} });
    expect(after.services).toEqual([]);
    expect(after.overrides).toEqual({});
  });
});
