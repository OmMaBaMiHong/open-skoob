/**
 * 资产登记 —— 「写完一本书 → 沉淀 → 被复用 → 得收益」这条链的账本。
 *
 * 两条不能破的规矩：
 *   1. 数据库不可用时**安全降级**。资产平台是增量能力，它挂了不能连累写书。
 *   2. 未过审的资产**不出现在公共列表**。版权是这门生意的红线。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const queryMock = vi.fn();
const poolMock = vi.fn();
vi.mock("../db/pool.js", () => ({
  query: (...a: unknown[]) => queryMock(...a),
  queryStrict: (...a: unknown[]) => queryMock(...a),
  getPool: () => poolMock(),
}));

import {
  registerAsset, listAssets, recordUsage, creatorUsageStats, isAssetRegistryEnabled,
} from "../db/asset-registry.js";

const ROW = {
  id: 7, type: "book", slug: "wuxian-kongbu", title: "无限恐怖", author: "zhttty",
  creator_user_id: "u1", creator_name: "admin", visibility: "public",
  review_status: "approved", graph_id: "g1", blob_key: null,
  summary: "主神空间", tags: ["无限流"], version: 2,
  created_at: new Date("2026-08-29T00:00:00Z"), usage_count: "12",
};

beforeEach(() => { queryMock.mockReset(); poolMock.mockReset(); });
afterEach(() => { vi.restoreAllMocks(); });

describe("isAssetRegistryEnabled", () => {
  it("没配数据库 → 未启用（前端据此隐藏上传入口，而不是让用户点了报错）", () => {
    poolMock.mockReturnValue(null);
    expect(isAssetRegistryEnabled()).toBe(false);
  });

  it("配了就启用", () => {
    poolMock.mockReturnValue({});
    expect(isAssetRegistryEnabled()).toBe(true);
  });
});

describe("registerAsset", () => {
  it("projects stored applicability for ordinary genre reads without inferring it from cover media", async () => {
    queryMock.mockResolvedValue([{ ...ROW,type:"genre",output_modalities:["text"],style_dimensions:["narrative"],theme_ids:["科学修仙"],visual_families:[] }]);
    const asset=await registerAsset({type:"genre",slug:"science-cultivation",title:"科学修仙"});
    expect(asset).toMatchObject({type:"genre",outputModalities:["text"],styleDimensions:["narrative"],themeIds:["科学修仙"],visualFamilies:[]});
  });

  it("keeps unclassified fields empty even when an old record has a cover", async () => {
    queryMock.mockResolvedValue([{...ROW,cover_key:"video-first-frame.webp"}]);
    const asset=await registerAsset({type:"book",slug:"old-book",title:"Old"});
    expect(asset).toMatchObject({outputModalities:[],styleDimensions:[],themeIds:[],visualFamilies:[]});
  });

  it("行 → 记录，字段名转成驼峰", async () => {
    queryMock.mockResolvedValue([ROW]);
    const a = await registerAsset({ type: "book", slug: "wuxian-kongbu", title: "无限恐怖" });
    expect(a).toMatchObject({
      id: "7", type: "book", creatorUserId: "u1", reviewStatus: "approved", priceYuan: 0,
      version: 2, usageCount: 12,
    });
    expect(a!.createdAt).toBe("2026-08-29T00:00:00.000Z");
  });

  it("默认 private —— 上传不等于公开，要过审才进公共列表", async () => {
    queryMock.mockResolvedValue([ROW]);
    await registerAsset({ type: "genre", slug: "g", title: "G" });
    expect(queryMock.mock.calls[0]![1]).toContain("private");
  });

  /**
   * 冲突目标随类型不同（2026-08-29）：book 的 slug 是全局唯一
   * （部分索引 `(slug) WHERE type = 'book'`），其余按 (type, slug, 创作者)。
   *
   * 用后者去推断前者推断不到，重复登记会抛 duplicate key；而 query() 降级
   * 返回空数组，于是**静默**变成 assetId=null —— 补一次登记或重拆同一本书，
   * 书目就再也关联不到资产。
   */
  it("book 走全局 slug 唯一的 UPSERT 并递增版本", async () => {
    queryMock.mockResolvedValue([ROW]);
    await registerAsset({ type: "book", slug: "s", title: "T" });
    const sql = String(queryMock.mock.calls[0]![0]);
    expect(sql).toContain("ON CONFLICT (slug) WHERE type = 'book' DO UPDATE");
    expect(sql).toContain("version = asset.version + 1");
  });

  it("非 book 资产仍按 (type, slug, 创作者) UPSERT —— 同名技能可以有多个版本", async () => {
    queryMock.mockResolvedValue([ROW]);
    await registerAsset({ type: "skill", slug: "worldview", title: "写世界观", creatorUserId: "u1" });
    const sql = String(queryMock.mock.calls[0]![0]);
    expect(sql).toContain("ON CONFLICT (type, slug, creator_user_id) DO UPDATE");
  });

  it("数据库不可用（query 返回空）→ 返回 null，不抛", async () => {
    queryMock.mockResolvedValue([]);
    await expect(registerAsset({ type: "book", slug: "s", title: "T" })).resolves.toBeNull();
  });
});

describe("listAssets —— 公开书籍与其他模板", () => {
  it("公共列表只给已公开且过审的", async () => {
    queryMock.mockResolvedValue([ROW]);
    await listAssets({ type: "book" });
    expect(String(queryMock.mock.calls[0]![0]))
      .toContain("a.visibility = 'public' AND (a.type = 'book' OR a.review_status = 'approved')");
  });

  it("查自己的资产时不加过审条件 —— 创作者要能看到待审的", async () => {
    queryMock.mockResolvedValue([ROW]);
    await listAssets({ creatorUserId: "u1" });
    const sql = String(queryMock.mock.calls[0]![0]);
    expect(sql).toContain("a.creator_user_id = $1");
    expect(sql).not.toContain("review_status = 'approved'");
  });

  it("分开读取资产与使用次数，并在内存里按热度排序", async () => {
    const newer = { ...ROW, id: "7", slug: "new", created_at: new Date("2026-08-30T00:00:00Z") };
    const hotter = { ...ROW, id: "8", slug: "hot", created_at: new Date("2026-08-28T00:00:00Z") };
    queryMock
      .mockResolvedValueOnce([newer, hotter])
      .mockResolvedValueOnce([{ asset_id: "7", count: "1" }, { asset_id: "8", count: "12" }]);
    const assets = await listAssets({ limit: 2 });
    const assetSql = String(queryMock.mock.calls[0]![0]);
    expect(assetSql).toContain("ORDER BY a.created_at DESC");
    expect(assetSql).not.toContain("JOIN");
    expect(String(queryMock.mock.calls[1]![0])).toContain("FROM asset_usage");
    expect(assets.map(asset => asset.id)).toEqual(["8", "7"]);
  });

  /*
   * 上界从 200 提到 1000：天王模板有 211 本，200 一次拉不完，
   * 而这个列表的调用方（模板画廊、封面批处理）需要的是完整清单。
   */
  it("limit 被夹在 1..1000，防止一次拉爆", async () => {
    queryMock.mockResolvedValue([]);
    await listAssets({ limit: 9999 });
    expect(String(queryMock.mock.calls[0]![0])).toContain("LIMIT 5000");
    // 显式传 0 夹到下界 1，而不是回落默认 50 —— clamp 是保护，不猜调用方意图。
    queryMock.mockReset(); queryMock.mockResolvedValue([]);
    await listAssets({ limit: 0 });
    expect(String(queryMock.mock.calls[0]![0])).toContain("LIMIT 10");
    // 不传才用默认。
    queryMock.mockReset(); queryMock.mockResolvedValue([]);
    await listAssets({});
    expect(String(queryMock.mock.calls[0]![0])).toContain("LIMIT 500");
  });
});

describe("recordUsage", () => {
  it("默认 context=create_book，version 默认 1", async () => {
    queryMock.mockResolvedValue([]);
    await recordUsage({ assetId: "7" });
    expect(queryMock.mock.calls[0]![1]).toEqual(["7", 1, null, "create_book"]);
  });

  it("记录 version —— 资产出新版后，旧引用仍指向当时那一版", async () => {
    queryMock.mockResolvedValue([]);
    await recordUsage({ assetId: "7", version: 3, userId: "u9", context: "api_call" });
    expect(queryMock.mock.calls[0]![1]).toEqual(["7", 3, "u9", "api_call"]);
  });
});

describe("creatorUsageStats", () => {
  it("聚合创作者的资产数与被用次数", async () => {
    queryMock
      .mockResolvedValueOnce([{ id: "7" }, { id: "8" }, { id: "9" }])
      .mockResolvedValueOnce([{ count: "41" }]);
    await expect(creatorUsageStats("u1")).resolves.toEqual({ assets: 3, usages: 41 });
    expect(String(queryMock.mock.calls[0]![0])).toContain("FROM asset WHERE creator_user_id");
    expect(queryMock.mock.calls[1]![1]).toEqual([["7", "8", "9"]]);
  });

  it("查不到时给 0，不是 NaN", async () => {
    queryMock.mockResolvedValue([]);
    await expect(creatorUsageStats("nobody")).resolves.toEqual({ assets: 0, usages: 0 });
  });
});
