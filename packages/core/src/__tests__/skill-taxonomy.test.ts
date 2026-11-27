import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { SkillLoader } from "../db/skill-loader.js";
import { upsertCapability, syncBuiltinCapability } from "../db/capability-store.js";
import { writeSkillTaxonomy, skillPresentationView } from "../db/skill-taxonomy.js";
import { parseSkillPackageManifest } from "../skills/skill-package.js";
import { loadConfiguredCapabilitySkills } from "../skills/external-loader.js";
import * as credentials from "../llm/credential-port.js";

const mocks = vi.hoisted(() => ({ query: vi.fn(), pool: null as unknown }));
vi.mock("../db/pool.js", () => ({ getPool: () => mocks.pool, requirePool: () => mocks.pool, query: mocks.query, queryStrict: mocks.query }));
vi.mock("../db/cover-store.js", () => ({ coverUrl: async (key: string) => `https://signed.invalid/${key}?expires=now` }));
let db: PGlite;
let pool: import("pg").Pool;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`CREATE TABLE asset(id BIGSERIAL PRIMARY KEY,type TEXT NOT NULL,slug TEXT NOT NULL,title TEXT NOT NULL,summary TEXT NOT NULL DEFAULT '',creator_user_id TEXT,creator_name TEXT,visibility TEXT NOT NULL DEFAULT 'private',review_status TEXT NOT NULL DEFAULT 'pending',lifecycle TEXT NOT NULL DEFAULT 'ready',version INT NOT NULL DEFAULT 1,source TEXT NOT NULL DEFAULT 'user',subtype TEXT NOT NULL DEFAULT '',catalog_group TEXT NOT NULL DEFAULT '',cover_key TEXT NOT NULL DEFAULT '',updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),UNIQUE(type,slug,creator_user_id));
    CREATE UNIQUE INDEX platform_asset ON asset(type,slug) WHERE creator_user_id IS NULL;
    CREATE TABLE asset_content(asset_id BIGINT,path TEXT,content TEXT,PRIMARY KEY(asset_id,path));
    CREATE TABLE asset_version(asset_id BIGINT,version INT,content JSONB,changelog TEXT,created_by TEXT,PRIMARY KEY(asset_id,version));
    CREATE TABLE user_asset_subscription(user_id TEXT,asset_id BIGINT,source TEXT DEFAULT 'user',enabled BOOLEAN DEFAULT true,PRIMARY KEY(user_id,asset_id));
    CREATE TABLE asset_usage(asset_id BIGINT,user_id TEXT,context TEXT);
    CREATE TABLE agent_run(slug TEXT,owner_id TEXT,session_id TEXT,lease_owner TEXT,lease_epoch INT,lease_until TIMESTAMPTZ,status TEXT,cancel_requested BOOLEAN DEFAULT false);
    CREATE TABLE agent_skill_operation(run_id TEXT,step_key TEXT,owner_id TEXT,session_id TEXT,kind TEXT,input_hash TEXT,asset_id BIGINT,version INT,package_hash TEXT);`);
  await db.exec(await readFile(new URL("../db/migrations/177_skill_creation_taxonomy.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../db/migrations/179_creative_style_library.sql", import.meta.url), "utf8"));
  const query = async (sql: string, args: unknown[] = []) => { const result = await db.query(sql, args); return { ...result, rowCount: result.rows.length || result.affectedRows || 0 }; };
  pool = { query, connect: async () => ({ query, release() {} }) } as never;
  mocks.pool = pool;
  mocks.query.mockImplementation(async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows);
});
afterAll(async () => { await db.close(); });
beforeEach(async () => { await db.exec("TRUNCATE asset,asset_content,asset_version,user_asset_subscription,asset_usage,agent_run,agent_skill_operation RESTART IDENTITY"); });
const files = (domains = ["motion_comic"], scene = ["ecommerce"], presentation?: Record<string, unknown>) => [{ path: "SKILL.md", content: `---\nname: visual-demo\ndescription: 视觉分镜方法\ncreationDomains: ${JSON.stringify(domains)}\napplicationScenes: ${JSON.stringify(scene)}\n${presentation ? `presentation: ${JSON.stringify(presentation)}\n` : ''}---\n先读当前分镜与已选角色，保持原身份。` }];
async function asset(slug: string, domains: string[], scenes: string[], owner: string | null = null) {
  const row = (await db.query<{ id: string }>(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status,creation_domains,application_scenes) VALUES('skill',$1,$1,$2,$3,'approved',$4,$5) RETURNING id::text`, [slug, owner, owner ? 'private' : 'public', domains, scenes])).rows[0]!;
  await db.query("INSERT INTO asset_content VALUES($1,'SKILL.md',$2)", [row.id, files(domains, scenes)[0]!.content]);
  await db.query("INSERT INTO user_asset_subscription(user_id,asset_id) VALUES('alice',$1)", [row.id]);
  return row.id;
}
it("filters creative format and commercial scene independently in real single-table queries", async () => {
  await asset('novel', ['novel'], ['self_media']);
  const comic = await asset('comic', ['short_drama', 'motion_comic'], ['ecommerce']);
  const common = await asset('common', ['general'], ['ecommerce']);
  await asset('other-scene', ['motion_comic'], ['game']);
  await asset('unknown', [], []);
  await asset('bob-private', ['motion_comic'], ['ecommerce'], 'bob');
  const store = new SkillLoader(pool);
  const filter = { domain: 'motion_comic' as const, scene: 'ecommerce' as const };
  expect((await store.market('alice', filter)).map(x => x.assetId)).toEqual([comic, common]);
  expect((await store.catalog('alice', filter)).map(x => x.assetId)).toEqual([comic, common]);
  expect((await store.market('alice')).map(x => x.id)).toContain('unknown');
  expect((await store.market('alice', { domain: 'novel' })).map(x => x.id)).not.toContain('comic');
});
it("preserves metadata when startup calls omit it and strips generated signed URLs on writes", async () => {
  const id = await asset('catalog-cover', ['motion_comic'], ['ecommerce']);
  await writeSkillTaxonomy(pool, id, {});
  expect((await db.query<{ creation_domains: string[] }>('SELECT creation_domains FROM asset WHERE id=$1', [id])).rows[0]?.creation_domains).toEqual(['motion_comic']);
  await writeSkillTaxonomy(pool, id, { presentation: { media: [{ type: 'video', objectKey: 'skills/demo.mp4', url: 'https://expired.invalid/temporary', posterKey: 'skills/demo.png', posterUrl: 'https://expired.invalid/poster', width: 720, height: 1280 }] } });
  const row = (await db.query<{ presentation: { media: unknown[] } }>('SELECT presentation FROM asset WHERE id=$1', [id])).rows[0]!;
  expect(row.presentation.media[0]).toEqual({ type: 'video', objectKey: 'skills/demo.mp4', posterKey: 'skills/demo.png', width: 720, height: 1280 });
  const view = await skillPresentationView({ ...row, cover_key: 'covers/asset/12.png' });
  expect(view.coverUrl).toContain('signed.invalid/covers/asset/12.png');
  expect(view.presentation.media?.[0]?.url).toContain('signed.invalid/skills/demo.mp4');
});
it("keeps legacy CRUD versions and metadata together without reclassifying an omitted update", async () => {
  const base = { type: 'skill' as const, id: 'legacy-method', title: '分镜方法', creatorUserId: 'alice', visibility: 'private' as const };
  const id = (await upsertCapability({ ...base, files: files(), creationDomains: ['motion_comic'], applicationScenes: ['ecommerce'] }))!;
  await upsertCapability({ ...base, title: '新标题', files: files() });
  const stored = (await db.query('SELECT creation_domains,application_scenes,version FROM asset WHERE id=$1', [id])).rows[0];
  expect(stored).toEqual({ creation_domains: ['motion_comic'], application_scenes: ['ecommerce'], version: 2 });
  const old = await new SkillLoader(pool).loadInstructions('alice', id, 1);
  expect(old.manifest.creationDomains).toEqual(['motion_comic']);
  expect(old.manifest.applicationScenes).toEqual(['ecommerce']);
});
it("records official source and subtype before the first version snapshot and preserves them on partial updates", async () => {
  const base = { type: 'skill' as const, id: 'official-comic', title: '漫剧官方工艺', files: files() };
  const id = (await upsertCapability({ ...base, source: 'builtin', subtype: 'builtin', creationDomains: ['motion_comic'], applicationScenes: ['self_media'] }))!;
  const first = (await db.query<{ content: { asset: unknown } }>('SELECT content FROM asset_version WHERE asset_id=$1 AND version=1', [id])).rows[0]!;
  expect(first.content.asset).toMatchObject({ source: 'builtin', subtype: 'builtin', creation_domains: ['motion_comic'], application_scenes: ['self_media'] });
  expect((await new SkillLoader(pool).load('alice', id)).manifest.creationDomains).toEqual(['motion_comic']);
  await upsertCapability({ ...base, title: '官方工艺说明修订' });
  expect((await db.query('SELECT source,subtype FROM asset WHERE id=$1', [id])).rows[0]).toEqual({ source: 'builtin', subtype: 'builtin' });
});
it("keeps unchanged startup sources on the same head and archives bytes only for a real change", async () => {
  const originalFiles = files(['novel'], ['self_media']);
  const seed = { id: 'stable-platform-method', title: '稳定内置方法', summary: '已有方法说明', catalogGroup: 'creation' as const, files: originalFiles };
  const first = await syncBuiltinCapability(seed);
  expect(first.changed).toBe(true);
  await db.query("UPDATE asset SET creation_domains=ARRAY['novel'],application_scenes=ARRAY['self_media'],presentation=$2 WHERE id=$1", [first.assetId, { coverWidth: 600, coverHeight: 900 }]);
  const before = (await db.query('SELECT version,creation_domains,application_scenes,presentation FROM asset WHERE id=$1', [first.assetId])).rows[0];
  for (let restart = 0; restart < 3; restart += 1) expect(await syncBuiltinCapability(seed)).toEqual({ assetId: first.assetId, changed: false });
  expect((await db.query('SELECT version,creation_domains,application_scenes,presentation FROM asset WHERE id=$1', [first.assetId])).rows[0]).toEqual(before);
  expect((await db.query('SELECT version FROM asset_version WHERE asset_id=$1 ORDER BY version', [first.assetId])).rows).toEqual([{ version: 1 }]);
  const next = await syncBuiltinCapability({ ...seed, files: [{ path: 'SKILL.md', content: originalFiles[0]!.content + '\n真实工艺修订。' }] });
  expect(next).toEqual({ assetId: first.assetId, changed: true });
  const loader = new SkillLoader(pool);
  expect((await loader.load('alice', first.assetId!, 1)).files).toEqual(originalFiles);
  expect((await loader.loadInstructions('alice', first.assetId!, 2)).instructions).toContain('真实工艺修订');
  expect((await db.query('SELECT version FROM asset_version WHERE asset_id=$1 ORDER BY version', [first.assetId])).rows).toEqual([{ version: 1 }, { version: 2 }]);
});
it("treats explicitly changed startup labels as a version while comparing JSON presentation semantically", async () => {
  const seed = { id: 'tagged-platform-method', title: '分类方法', files: files(), creationDomains: ['short_drama', 'motion_comic'] as const,
    applicationScenes: ['self_media'] as const, presentation: { coverWidth: 600, coverHeight: 900 } };
  const first = await syncBuiltinCapability(seed);
  expect((await syncBuiltinCapability({ ...seed, creationDomains: ['motion_comic', 'short_drama'], presentation: { coverHeight: 900, coverWidth: 600 } })).changed).toBe(false);
  expect((await syncBuiltinCapability({ ...seed, applicationScenes: ['ecommerce'] })).changed).toBe(true);
  expect((await db.query('SELECT version,application_scenes FROM asset WHERE id=$1', [first.assetId])).rows[0]).toEqual({ version: 2, application_scenes: ['ecommerce'] });
});
it("uses each snapshot's explicit metadata before an older unchanged frontmatter declaration", async () => {
  const originalFiles = files(['novel'], ['self_media'], { media: [{ type: 'image', objectKey: 'original.png' }] });
  const base = { type: 'skill' as const, id: 'same-method', title: '同一方法', creatorUserId: 'alice', visibility: 'private' as const, files: originalFiles };
  const id = (await upsertCapability({ ...base, creationDomains: ['novel'], applicationScenes: ['self_media'], presentation: { media: [{ type: 'image', objectKey: 'original.png' }] } }))!;
  await db.query("UPDATE asset SET cover_key='updated-cover.png' WHERE id=$1", [id]);
  await upsertCapability({ ...base, creationDomains: ['short_drama'], applicationScenes: ['ecommerce'], presentation: { media: [{ type: 'video', objectKey: 'new-preview.mp4', width: 1280, height: 720 }] } });
  const store = new SkillLoader(pool);
  for (const value of [await store.load('alice', id, 2), await store.describe('alice', id, 2, { selected: true }), await store.loadInstructions('alice', id, 2)]) {
    expect(value.manifest.creationDomains).toEqual(['short_drama']);
    expect(value.manifest.applicationScenes).toEqual(['ecommerce']);
    expect(value.manifest.presentation?.media?.[0]?.type).toBe('video');
  }
  expect((await store.loadInstructions('alice', id, 2)).manifest.coverUrl).toContain('updated-cover.png');
  const first = await store.loadInstructions('alice', id, 1);
  expect(first.manifest.creationDomains).toEqual(['novel']);
  expect(first.manifest.presentation.media?.[0]?.type).toBe('image');
  expect(first.manifest.coverUrl).toContain('updated-cover.png');
  expect(first.manifest.coverSource).toBe('current_asset');
});
it("reads a cover uploaded after saving on the same method version, while keeping its cases fixed", async () => {
  const id = (await upsertCapability({ type: 'skill', id: 'save-before-cover', title: '先保存方法再上传配图', creatorUserId: 'alice', visibility: 'private', files: files(),
    creationDomains: ['motion_comic'], presentation: { media: [{ type: 'image', objectKey: 'versioned-case.png' }] } }))!;
  await db.query("UPDATE asset SET cover_key='cover-upload-after-save.png' WHERE id=$1", [id]);
  const store = new SkillLoader(pool);
  for (const value of [await store.describe('alice', id, 1, { selected: true }), await store.loadInstructions('alice', id, 1)]) {
    expect(value.manifest.coverUrl).toContain('cover-upload-after-save.png');
    expect(value.manifest.coverSource).toBe('current_asset');
    expect(value.manifest.presentation.media?.[0]?.url).toContain('versioned-case.png');
  }
  expect((await store.market('alice')).find(item => item.assetId === id)?.coverUrl).toContain('cover-upload-after-save.png');
  expect((await db.query('SELECT version FROM asset WHERE id=$1', [id])).rows[0]).toEqual({ version: 1 });
});
it("adds only an explicitly selected uninstalled builtin, with no automatic subscription or permission widening", async () => {
  const id = (await upsertCapability({ type: 'skill', id: 'try-comic', title: '显式漫剧方法', source: 'builtin', subtype: 'builtin', files: files(), creationDomains: ['motion_comic'] }))!;
  const disabled = await asset('disabled-method', ['motion_comic'], []);
  await db.query("UPDATE user_asset_subscription SET enabled=false WHERE asset_id=$1", [disabled]);
  const privateId = await asset('private-other', ['motion_comic'], [], 'bob');
  const ordinary = await asset('ordinary-public', ['motion_comic'], [], 'bob');
  await db.query("UPDATE asset SET visibility='public' WHERE id=$1", [ordinary]);
  await db.query('DELETE FROM user_asset_subscription WHERE asset_id=$1', [ordinary]);
  const before = (await db.query('SELECT user_id,asset_id,enabled FROM user_asset_subscription ORDER BY asset_id')).rows;
  const identity = vi.spyOn(credentials, 'currentUserId').mockReturnValue('alice');
  try {
    expect((await loadConfiguredCapabilitySkills()).skills).toEqual([]);
    const selected = await loadConfiguredCapabilitySkills([id, disabled, privateId, ordinary]);
    expect(selected.skills.map(skill => skill.assetId)).toEqual([id]);
    expect(selected.diagnostics).toHaveLength(3);
    const loaded = await selected.loadSkill!(selected.skills[0]!);
    expect(loaded.body).toContain('先读当前分镜');
    expect(loaded.creationDomains).toEqual(['motion_comic']);
  } finally { identity.mockRestore(); }
  expect((await db.query('SELECT user_id,asset_id,enabled FROM user_asset_subscription ORDER BY asset_id')).rows).toEqual(before);
});
it("saves and restores full skill packages including their explicit dimensions", async () => {
  await db.exec("INSERT INTO agent_run VALUES('run','alice','session','worker',1,now()+interval '1 hour','running',false)");
  const lease = { id: 'run', ownerId: 'alice', sessionId: 'session', worker: 'worker', epoch: 1 } as never;
  const store = new SkillLoader(pool);
  const first = await store.save(lease, 'save-1', { files: files(['novel'], ['self_media'], { media: [{ type: 'image', objectKey: 'v1.png', width: 600, height: 900 }] }) });
  await db.query("UPDATE asset SET cover_key='v2-cover.png' WHERE id=$1", [first.assetId]);
  await store.save(lease, 'save-2', { assetId: first.assetId, expectedVersion: 1, files: files(['short_drama'], ['ecommerce'], { media: [{ type: 'video', objectKey: 'v2.mp4', width: 1280, height: 720 }] }) });
  expect((await store.load('alice', first.assetId, 1)).manifest.creationDomains).toEqual(['novel']);
  const described = await store.describe('alice', first.assetId, 1);
  expect(described.manifest.creationDomains).toEqual(['novel']);
  expect(described.manifest.presentation.media?.[0]?.type).toBe('image');
  const original = await store.loadInstructions('alice', first.assetId, 1);
  expect(original.manifest.creationDomains).toEqual(['novel']);
  expect(original.manifest.applicationScenes).toEqual(['self_media']);
  expect(original.manifest.presentation.media?.[0]?.url).toContain('v1.png');
  expect(original.manifest.coverUrl).toContain('v2-cover.png');
  expect(original.manifest.coverSource).toBe('current_asset');
  expect(original.metadataSource).toBe('version_snapshot');
  const current = await store.loadInstructions('alice', first.assetId, 2);
  expect(current.manifest.creationDomains).toEqual(['short_drama']);
  expect(current.manifest.presentation.media?.[0]?.url).toContain('v2.mp4');
  expect(current.manifest.coverUrl).toContain('v2-cover.png');
  await store.restore(lease, 'restore-1', { assetId: first.assetId, expectedVersion: 2, restoreVersion: 1 });
  const row = (await db.query('SELECT creation_domains,application_scenes,version FROM asset WHERE id=$1', [first.assetId])).rows[0];
  expect(row).toEqual({ creation_domains: ['novel'], application_scenes: ['self_media'], version: 3 });
  expect((await store.loadInstructions('alice', first.assetId, 3)).manifest.presentation.media?.[0]?.url).toContain('v1.png');
  expect((await store.loadInstructions('alice', first.assetId, 3)).manifest.coverUrl).toContain('v2-cover.png');
});
it("does not change method text or versions when backfilling known legacy novel metadata", async () => {
  const id = await asset('creation-character', [], []);
  const unknown = await asset('future-film-method', [], []);
  await db.query("UPDATE asset SET catalog_group='creation' WHERE id=$1", [unknown]);
  const before = (await db.query('SELECT content FROM asset_content WHERE asset_id=$1', [id])).rows[0];
  await db.exec(await readFile(new URL('../db/migrations/177_skill_creation_taxonomy.sql', import.meta.url), 'utf8'));
  expect((await db.query('SELECT creation_domains,version FROM asset WHERE id=$1', [id])).rows[0]).toEqual({ creation_domains: ['novel'], version: 1 });
  expect((await db.query('SELECT content FROM asset_content WHERE asset_id=$1', [id])).rows[0]).toEqual(before);
  expect((await db.query('SELECT creation_domains FROM asset WHERE id=$1', [unknown])).rows[0]).toEqual({ creation_domains: [] });
});
it("reads multiple labels through the same manifest parser", () => {
  const manifest = parseSkillPackageManifest(files(['short_drama','motion_comic'], ['self_media','ecommerce'])[0]!.content, 'db');
  expect(manifest.creationDomains).toEqual(['short_drama','motion_comic']);
  expect(manifest.applicationScenes).toEqual(['self_media','ecommerce']);
});

it("keeps target media independent of creative domain and preview media, preserving unclassified records", async () => {
  const text = await asset('text-in-general', ['general'], ['ecommerce']);
  const video = await asset('video-in-general', ['general'], ['ecommerce']);
  const unclassified = await asset('unknown-output', ['motion_comic'], ['ecommerce']);
  await writeSkillTaxonomy(pool, text, { outputModalities: ['text'], presentation: { media: [{ type: 'video', url: 'https://case.test/movie.mp4' }] } });
  await writeSkillTaxonomy(pool, video, { outputModalities: ['text', 'video'] });
  const loader = new SkillLoader(pool);
  const filter = { domain: 'motion_comic' as const, scene: 'ecommerce' as const, output: 'video' as const };
  expect((await loader.market('alice', filter)).map(item => item.assetId)).toEqual([video]);
  expect((await loader.catalog('alice', filter)).map(item => item.assetId)).toEqual([video]);
  expect((await loader.market('alice')).find(item => item.assetId === unclassified)?.outputModalities).toEqual([]);
  expect((await loader.load('alice', text)).manifest.outputModalities).toEqual(['text']);
  await writeSkillTaxonomy(pool, video, {});
  expect((await loader.load('alice', video)).manifest.outputModalities).toEqual(['text', 'video']);
});
it("round-trips output applicability across pinned versions and restores without inferring from a case", async () => {
  await db.exec("INSERT INTO agent_run VALUES('run','alice','session','worker',1,now()+interval '1 hour','running',false)");
  const lease = { id: 'run', ownerId: 'alice', sessionId: 'session', worker: 'worker', epoch: 1 } as never;
  const loader = new SkillLoader(pool);
  const methodFiles = (outputs: string[]) => [{ path: 'SKILL.md', content: `---\nname: media-method\ndescription: 多媒介方法\ncreationDomains: ["general"]\noutputModalities: ${JSON.stringify(outputs)}\n---\n按任务处理。` }];
  const first = await loader.save(lease, 'save-output-1', { files: methodFiles(['text', 'audio']) });
  await loader.save(lease, 'save-output-2', { assetId: first.assetId, expectedVersion: 1, files: methodFiles(['image', 'video']) });
  for (const read of [await loader.load('alice', first.assetId, 1), await loader.describe('alice', first.assetId, 1), await loader.loadInstructions('alice', first.assetId, 1)]) {
    expect(read.manifest.outputModalities).toEqual(['text', 'audio']);
  }
  await loader.restore(lease, 'restore-output-1', { assetId: first.assetId, expectedVersion: 2, restoreVersion: 1 });
  expect((await loader.loadInstructions('alice', first.assetId, 3)).manifest.outputModalities).toEqual(['text', 'audio']);
  expect((await db.query('SELECT output_modalities FROM asset WHERE id=$1', [first.assetId])).rows[0]).toEqual({ output_modalities: ['text', 'audio'] });
});
