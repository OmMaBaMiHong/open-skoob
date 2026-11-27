import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { SkillLoader } from "../db/skill-loader.js";
import { createPgCatalogSchema, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";

let pg: PgCatalogSchema;
beforeAll(async () => { pg = await createPgCatalogSchema("progressive_skill"); }, 60000);
afterAll(async () => { await pg?.cleanup(); });

it.each([false, true])("reads only instructions, then the requested resource (archived=%s)", async archived => {
  const owner = randomUUID();
  const asset = (await pg.pool.query("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES('skill',$1,'按需技能',$2,'private') RETURNING id", [randomUUID(), owner])).rows[0];
  const files = [
    { path: "SKILL.md", content: "---\nname: progressive-test\ndescription: 按需读取规则与参考\n---\n需要时读取 references/a.md。" },
    { path: "references/a.md", content: "目标资源😀正文" },
    { path: "references/b.md", content: "UNREQUESTED_RESOURCE_BODY".repeat(1000) },
  ];
  for (const file of files) await pg.pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,$2,$3)", [asset.id, file.path, file.content]);
  if (archived) await pg.pool.query("INSERT INTO asset_version(asset_id,version,content) VALUES($1,1,$2)", [asset.id, { format: "skoob-skill-package-v1", packageHash: "a".repeat(64), files }]);
  const returned: string[] = [];
  const store = new SkillLoader({ connect: async () => {
    const client = await pg.pool.connect();
    return { release: () => client.release(), query: async (...args: unknown[]) => {
      const result = await (client.query as (...args: unknown[]) => Promise<{ rows: unknown[] }>)(...args);
      returned.push(JSON.stringify(result.rows)); return result;
    } };
  } } as never);
  const wholePackage = vi.spyOn(store, "load");
  const instructions = await store.loadInstructions(owner, String(asset.id), 1);
  expect(instructions.instructions).toContain("需要时读取");
  expect(instructions.resources.map(file => file.path)).toEqual(["references/a.md", "references/b.md"]);
  expect(returned.join("")).not.toContain("目标资源");
  expect(returned.join("")).not.toContain("UNREQUESTED_RESOURCE_BODY");
  returned.length = 0;
  const resource = await store.readResource(owner, String(asset.id), 1, "references/a.md", 0, 4);
  expect(resource.content).toBe("目标资源");
  expect(resource.nextCursor).toBe(4);
  expect(returned.join("")).not.toContain("UNREQUESTED_RESOURCE_BODY");
  expect(returned.join("")).not.toContain("需要时读取");
  expect(returned.join("")).not.toContain("正文");
  expect((await store.readResource(owner, String(asset.id), 1, "references/a.md", 4, 1)).content).toBe("😀");
  expect(wholePackage).not.toHaveBeenCalled();
  expect((await pg.pool.query("SELECT count(*)::int AS n FROM asset_version WHERE asset_id=$1", [asset.id])).rows[0].n).toBe(archived ? 1 : 0);
});

it("uninstalls only the exact user binding while retaining both same-name platform assets", async () => {
  const owner = randomUUID(), store = new SkillLoader(pg.pool), slug = `same-${randomUUID()}`;
  const ids: string[] = [];
  for (const creator of [randomUUID(), randomUUID()]) {
    const row = (await pg.pool.query("INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status) VALUES('skill',$1,'同名方法',$2,'public','approved') RETURNING id", [slug, creator])).rows[0];
    ids.push(String(row.id));
    await pg.pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'SKILL.md','此前加载的规则')", [row.id]);
    await store.install(owner, String(row.id));
  }
  const before = await store.loadInstructions(owner, ids[1]!);
  expect((await store.market(owner)).filter(item => ids.includes(item.assetId)).map(item => item.installed)).toEqual([true, true]);
  await store.uninstall(owner, ids[1]!); await store.uninstall(owner, ids[1]!);
  expect((await store.catalog(owner)).map(item => item.assetId)).toContain(ids[0]);
  expect((await store.catalog(owner)).map(item => item.assetId)).not.toContain(ids[1]);
  expect((await store.market(owner)).find(item => item.assetId === ids[1])?.installed).toBe(false);
  expect((await pg.pool.query("SELECT id::text FROM asset WHERE id=ANY($1::bigint[])", [ids])).rows).toHaveLength(2);
  expect((await pg.pool.query("SELECT content FROM asset_content WHERE asset_id=$1", [ids[1]])).rows[0].content).toBe(before.instructions);
  expect((await store.loadInstructions(owner, ids[1]!)).instructions).toBe(before.instructions);
  await expect(store.describe(owner, ids[1]!)).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });
});

it("does not bind a non-Skill asset through the Skill loader", async () => {
  const owner = randomUUID(), loader = new SkillLoader(pg.pool);
  const id = String((await pg.pool.query("INSERT INTO asset(type,slug,title,creator_user_id) VALUES('agent',$1,'私人角色',$2) RETURNING id", [randomUUID(), owner])).rows[0].id);
  expect(await loader.install(owner, id)).toMatchObject({ ok: true, changed: false, message: expect.any(String) });
  expect((await pg.pool.query("SELECT asset_id FROM user_asset_subscription WHERE user_id=$1", [owner])).rows).toEqual([]);
});

it("lists owned and builtin skills only while bound, and keeps their old references readable", async () => {
  const owner = randomUUID(), loader = new SkillLoader(pg.pool);
  for (const creator of [owner, null]) {
    const id = String((await pg.pool.query(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status,source,subtype)
      VALUES('skill',$1,'可卸载方法',$2,'public','approved','builtin','builtin') RETURNING id`, [randomUUID(), creator])).rows[0].id);
    await pg.pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'SKILL.md','原有规则')", [id]);
    expect((await loader.catalog(owner)).some(skill => skill.assetId === id)).toBe(false);
    await loader.install(owner, id);
    expect((await loader.catalog(owner)).some(skill => skill.assetId === id)).toBe(true);
    await loader.uninstall(owner, id);
    expect((await loader.catalog(owner)).some(skill => skill.assetId === id)).toBe(false);
    expect((await loader.loadInstructions(owner, id)).instructions).toBe('原有规则');
  }
});

it("treats missing and unusual references as notices without granting private access", async () => {
  const owner = randomUUID(), loader = new SkillLoader(pg.pool);
  for (const reference of ['中文 方法', '99999999999999999999', 'unknown_method']) {
    expect(await loader.install(owner, reference)).toMatchObject({ ok: true, changed: false, message: expect.any(String) });
    expect(await loader.uninstall(owner, reference)).toMatchObject({ ok: true, changed: false, message: expect.any(String) });
  }
  const id = String((await pg.pool.query("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES('skill',$1,'私人方法',$2,'private') RETURNING id", [randomUUID(), randomUUID()])).rows[0].id);
  expect(await loader.install(owner, id)).toMatchObject({ ok: true, changed: false });
  await expect(loader.loadInstructions(owner, id)).rejects.toMatchObject({ code: 'SKILL_NOT_FOUND' });
  expect((await pg.pool.query("SELECT asset_id FROM user_asset_subscription WHERE user_id=$1", [owner])).rows).toEqual([]);
});
