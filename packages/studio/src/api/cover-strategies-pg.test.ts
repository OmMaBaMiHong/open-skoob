import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPgCatalogSchema, type PgCatalogSchema } from "../../../core/src/__tests__/helpers/pg-catalog-schema.js";
import { COVER_CONFIG_KEY, defaultCoverConfig, loadCoverConfig, publicCoverStyles, resolveCoverStyle, saveCoverConfig } from "./cover-strategies.js";

let pg: PgCatalogSchema;
beforeAll(async () => { pg = await createPgCatalogSchema("cover_strategies"); }, 60_000);
beforeEach(async () => { await pg.truncateAll(); });
afterAll(async () => { if (pg) await pg.cleanup(); });

describe("封面配置真实 PostgreSQL 发布", () => {
  it("真实迁移字段接收版本资产，旧脑洞画风与质量尾缀快照保持原值", async () => {
    const schema = await pg.pool.query<{ schema: string }>("SELECT current_schema() AS schema");
    expect(schema.rows[0]!.schema).toBe(pg.schema);
    expect(schema.rows[0]!.schema).toMatch(/^cattest_/);
    await expect(loadCoverConfig()).resolves.toBeNull();
    const legacy = { artStyle: "旧水墨", imagePrompt: "旧版完整画面要求", focus: "历史线索" };
    const asset = await pg.pool.query<{ id: string }>("INSERT INTO asset(type,subtype,slug,title,source,visibility,review_status) VALUES('strategy','brainstorm','old-history','旧历史','builtin','public','approved') RETURNING id::text");
    await pg.pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'strategy.json',$2)", [asset.rows[0]!.id, JSON.stringify(legacy)]);
    await pg.pool.query("INSERT INTO platform_config(key,value) VALUES('brainstorm.illustration_quality','旧版质量尾缀'),('tianmo.cover-enabled','true')");

    const config = await saveCoverConfig(defaultCoverConfig("platform-owner"), 0);
    expect(config.version).toBe(1);
    expect(await loadCoverConfig()).toEqual(config);
    const rows = await pg.pool.query<{ subtype: string; source: string; visibility: string; version: number; path: string; content: string }>("SELECT a.subtype,a.source,a.visibility,a.version,c.path,c.content FROM asset a JOIN asset_content c ON c.asset_id=a.id WHERE a.type='strategy' AND a.subtype='cover' ORDER BY a.id");
    expect(rows.rows).toHaveLength(config.styles.length);
    rows.rows.forEach((row, index) => {
      expect(row).toMatchObject({ subtype: "cover", source: "platform", visibility: "private", version: 1, path: "strategy.json" });
      expect(JSON.parse(row.content)).toEqual({ ...config.styles[index], configVersion: 1 });
    });
    const snapshot = await pg.pool.query<{ value: string }>("SELECT value FROM platform_config WHERE key='tiangong.cover.legacy-snapshot'");
    const saved = JSON.parse(snapshot.rows[0]!.value);
    expect(saved.strategies).toEqual([expect.objectContaining({ id: asset.rows[0]!.id, content: JSON.stringify(legacy) })]);
    expect(saved.settings).toEqual(expect.arrayContaining([{ key: "brainstorm.illustration_quality", value: "旧版质量尾缀" }, { key: "tianmo.cover-enabled", value: "true" }]));
    const original = await pg.pool.query<{ content: string }>("SELECT content FROM asset_content WHERE asset_id=$1 AND path='strategy.json'", [asset.rows[0]!.id]);
    expect(original.rows[0]!.content).toBe(JSON.stringify(legacy));
  });

  it("停用结果持久化且旧版本仍可回溯，不会在再次读取时补回种子", async () => {
    const first = await saveCoverConfig(defaultCoverConfig("platform-owner"), 0);
    const disabled = await saveCoverConfig({ ...first, styles: first.styles.map(style => ({ ...style, enabled: false })) }, first.version);
    const loaded = (await loadCoverConfig())!;
    expect(loaded).toEqual(disabled);
    expect(loaded.version).toBe(2);
    expect(publicCoverStyles(loaded)).toEqual([]);
    expect(() => resolveCoverStyle(loaded, { genre: "历史" })).toThrow("停用");
    const versions = await pg.pool.query<{ version: number; count: string }>("SELECT version,count(*)::text FROM asset WHERE type='strategy' AND subtype='cover' GROUP BY version ORDER BY version");
    expect(versions.rows).toEqual([{ version: 1, count: "6" }, { version: 2, count: "6" }]);
    const oldStyle = await pg.pool.query<{ content: string }>("SELECT c.content FROM asset a JOIN asset_content c ON c.asset_id=a.id WHERE a.slug='tiangong-cover-v1-history-ark'");
    expect(JSON.parse(oldStyle.rows[0]!.content).enabled).toBe(true);
  });

  it("并发发布相同版本只有一个胜出，失败方不产生多余资产", async () => {
    const first = await saveCoverConfig(defaultCoverConfig("platform-owner"), 0);
    const results = await Promise.allSettled([
      saveCoverConfig({ ...first, defaultStyleId: "history-ark" }, 1),
      saveCoverConfig({ ...first, defaultStyleId: "urban-emotion" }, 1),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const failure = results.find(result => result.status === "rejected");
    expect(failure?.status === "rejected" && failure.reason.message).toContain("版本冲突");
    const winner = results.find(result => result.status === "fulfilled");
    expect(await loadCoverConfig()).toEqual(winner?.status === "fulfilled" ? winner.value : null);
    const rows = await pg.pool.query<{ count: string }>("SELECT count(*)::text FROM asset WHERE subtype='cover' AND version=2");
    expect(rows.rows[0]!.count).toBe("6");
  });

  it("真实数据库约束在第二个资产拒写时，已写资产和配置发布一起回滚", async () => {
    const first = await saveCoverConfig(defaultCoverConfig("platform-owner"), 0);
    // Inject a real storage failure after the first style asset has been written.
    await pg.pool.query("ALTER TABLE asset ADD CONSTRAINT cover_test_reject_title CHECK(title <> 'reject-second-style')");
    try {
      const candidate = structuredClone(first);
      candidate.styles[1]!.name = "reject-second-style";
      await expect(saveCoverConfig(candidate, 1)).rejects.toThrow("cover_test_reject_title");
      expect(await loadCoverConfig()).toEqual(first);
      const leaked = await pg.pool.query<{ count: string }>("SELECT count(*)::text FROM asset WHERE subtype='cover' AND version=2");
      expect(leaked.rows[0]!.count).toBe("0");
      const current = await pg.pool.query<{ value: string }>("SELECT value FROM platform_config WHERE key=$1", [COVER_CONFIG_KEY]);
      expect(JSON.parse(current.rows[0]!.value).version).toBe(1);
    } finally {
      await pg.pool.query("ALTER TABLE asset DROP CONSTRAINT cover_test_reject_title");
    }
  });
});
