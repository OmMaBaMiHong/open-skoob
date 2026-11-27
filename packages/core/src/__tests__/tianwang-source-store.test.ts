/**
 * 母本：登记在 PG、正文在对象存储。
 *
 * 替代 `.skoob/tianwang/sources/<id>/` —— 老形状把登记（source.json）和三份
 * 正文（原件 / 归一 / 按章切开）都摊在磁盘上，列表靠扫目录。换掉它不是为了
 * 快，是因为**存和查得是同一个真相源**：实测只有「按章切开」那份进过对象
 * 存储，原件与归一文一个字节都没有——《无限恐怖》在对象存储里 0 个对象、
 * 本地 8.5MB，换台机器就没了，而且没有任何提示。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import {
  registerSource, listSources, listSourcesByOriginal, readSourceRow, markSourceDeconstructed, deleteSourceRow,
  assertSourceId, sourceRootPrefix, originalKey, canonicalKey, analysisBookPrefix,
  readAnalysisFile, readCanonical,
} from "../db/tianwang-source-store.js";
import { __setS3ForTest } from "../db/source-store.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

const BASE = {
  title: "红楼抄家后", author: "佚名",
  sourceEncoding: "utf-8", normalizedEncoding: "utf-8",
  originalSha256: "a".repeat(64), canonicalSha256: "b".repeat(64),
  originalFileName: "红楼.txt", chapterCount: 174,
};

describe("对象键", () => {
  it("按 sourceId 分前缀，与 upload-store 的原件键对齐", () => {
    expect(sourceRootPrefix("honglou")).toBe("tianwang/sources/honglou/");
    expect(originalKey("honglou", "a.txt")).toBe("tianwang/sources/honglou/original/a.txt");
    expect(canonicalKey("honglou")).toBe("tianwang/sources/honglou/canonical/source.txt");
    expect(analysisBookPrefix("honglou")).toBe("tianwang/sources/honglou/analysis-book/");
  });

  it("脏 sourceId 一律拒 —— 它会被拼进对象键，放过去就是写到别的前缀", () => {
    for (const bad of ["../escape", "/abs", "UPPER", "", "a/b", "带中文"]) {
      expect(() => assertSourceId(bad)).toThrow(/sourceId is invalid/u);
    }
    expect(() => assertSourceId("honglou-chaojia")).not.toThrow();
  });
});

describe("母本对象读取", () => {
  afterEach(() => { __setS3ForTest(null); });

  it.each(["NoSuchKey", "NotFound"])("只有对象不存在（%s）才返回 null", async name => {
    __setS3ForTest({ send: async () => { throw Object.assign(new Error(name), { name }); } } as never);
    await expect(readAnalysisFile("demo", "chapters/0742.md")).resolves.toBeNull();
    await expect(readCanonical("demo")).resolves.toBeNull();
  });

  it.each(["ECONNRESET", "AccessDenied", "InternalError"])("保留 %s 读取故障，不伪装成缺章", async name => {
    const error = Object.assign(new Error(name), { name });
    __setS3ForTest({ send: async () => { throw error; } } as never);
    await expect(readAnalysisFile("demo", "chapters/0742.md")).rejects.toMatchObject({ name, cause: error });
    await expect(readCanonical("demo")).rejects.toMatchObject({ name, cause: error });
  });

  it("正文流中断也保留原始故障", async () => {
    const error = new Error("正文流 ECONNRESET");
    // 2c19cdf2 起读对象走 transformToByteArray（原来是 transformToString），桩对齐真实读法。
    __setS3ForTest({ send: async () => ({ Body: { transformToByteArray: async () => { throw error; }, transformToString: async () => { throw error; } } }) } as never);
    await expect(readAnalysisFile("demo", "chapters/0635.md")).rejects.toMatchObject({ cause: error, message: expect.stringContaining("chapters/0635.md") });
  });
});

describeDb("母本登记（PG）", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("tianwang-source"); }, 60_000);
  beforeEach(async () => { await pg.truncateAll(); });
  afterAll(async () => { if (pg) await pg.cleanup(); });

  it("登记 → 读回 → 列表", async () => {
    await registerSource({ sourceId: "honglou", ...BASE });
    const row = await readSourceRow("honglou");
    expect(row).toMatchObject({ sourceId: "honglou", title: "红楼抄家后", chapterCount: 174, state: "undeconstructed" });
    expect((await listSources()).map((r) => r.sourceId)).toEqual(["honglou"]);
  });

  it("用用户和原文指纹查询，重复上传匹配不到其他用户或不同内容", async () => {
    for (const [id, owner, hash] of [["mine", "1", BASE.originalSha256], ["foreign", "2", BASE.originalSha256], ["changed", "1", "c".repeat(64)]]) {
      await registerSource({ sourceId: id!, ...BASE, originalSha256: hash! });
      await pg.pool.query("UPDATE tianwang_source SET owner_user_id=$2 WHERE source_id=$1", [id, owner]);
    }
    expect((await listSourcesByOriginal("1", BASE.originalSha256)).map(row => row.sourceId)).toEqual(["mine"]);
    await expect(listSourcesByOriginal("1", "invalid")).rejects.toThrow("fingerprint");
  });

  it("重复登记是更新，不是报错 —— 重传同一本母本很常见", async () => {
    await registerSource({ sourceId: "honglou", ...BASE });
    await registerSource({ sourceId: "honglou", ...BASE, title: "改了名", chapterCount: 175 });
    const rows = await listSources();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "改了名", chapterCount: 175 });
  });

  it("标记已拆解", async () => {
    await registerSource({ sourceId: "honglou", ...BASE });
    expect((await markSourceDeconstructed("honglou"))?.state).toBe("deconstructed");
    expect((await readSourceRow("honglou"))?.state).toBe("deconstructed");
  });

  it("标记不存在的母本返回 null，不抛 —— 「不存在」和「失败」是两回事", async () => {
    expect(await markSourceDeconstructed("nope")).toBeNull();
    expect(await readSourceRow("nope")).toBeNull();
  });

  it("列表按创建时间倒序", async () => {
    await registerSource({ sourceId: "first", ...BASE });
    await new Promise((r) => setTimeout(r, 10));
    await registerSource({ sourceId: "second", ...BASE });
    expect((await listSources()).map((r) => r.sourceId)).toEqual(["second", "first"]);
  });

  it("删除", async () => {
    await registerSource({ sourceId: "honglou", ...BASE });
    await deleteSourceRow("honglou");
    expect(await readSourceRow("honglou")).toBeNull();
  });

  it("脏 sourceId 进不了库 —— 应用层拦一次，约束再拦一次", async () => {
    await expect(registerSource({ sourceId: "../x", ...BASE })).rejects.toThrow(/sourceId is invalid/u);
  });
});
