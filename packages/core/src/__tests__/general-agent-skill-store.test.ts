import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { requirePool } from "../db/pool.js";
import { GeneralAgentStore } from "../db/general-agent-store.js";
import { SkillLoader } from "../db/skill-loader.js";
import { createGeneralSkillReadTools } from "../agent/general/skill-tools.js";
import { listSubscribed, subscribeCapability } from "../db/capability-store.js";
import { loadConfiguredCapabilitySkills } from "../skills/external-loader.js";
import { setCredentialResolver } from "../llm/credential-port.js";
import { createCapabilitySnapshot } from "../db/capability-snapshot.js";
import { createPgCatalogSchema, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";

const pack = (body = "确认材料后，分析反派目标并引用原文。", name = "antagonist-analysis") => ({ files: [
  { path: "SKILL.md", content: `---\nname: ${name}\ndescription: 分析小说反派的方法\n---\n${body}\n` },
  { path: "references/反派.md", content: "目标、行动、代价。" },
] });
const pool = () => requirePool();
const skills = () => new SkillLoader(pool());
let pg: PgCatalogSchema;
beforeAll(async () => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  pg = await createPgCatalogSchema("skill_binding");
  expect((await pg.pool.query("SELECT current_schema() AS schema")).rows[0].schema).toBe(pg.schema);
}, 60000);
afterAll(async () => { await pg?.cleanup(); });
async function persona(ownerId: string | null, origin = "user", profileExtra: Record<string, unknown> = {}) {
  const uid = `a_${randomUUID()}`;
  await pool().query("INSERT INTO agent(uid,name,origin,owner_user_id,profile_extra) VALUES($1,$1,$2,$3,$4)", [uid, origin, ownerId, profileExtra]);
  return uid;
}
async function profile(uid: string) { return (await pool().query("SELECT profile_extra FROM agent WHERE uid=$1", [uid])).rows[0].profile_extra; }
async function actor(ownerId = randomUUID()) {
  const store = new GeneralAgentStore(pool()); const { sessionId } = await store.createSession(ownerId, randomUUID());
  const { runId } = await store.submitMessage(ownerId, { messageId: randomUUID(), sessionId, parts: [{ type: "text", text: "保存分析技能" }],
    model: { service: "fixture", model: "fixture" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
  const lease = (await store.claimRun(runId, randomUUID(), 120000))!;
  return { lease, store, ownerId, sessionId };
}

describe("private versioned skill store with real PG", () => {
  it("reads catalog declarations and selected metadata without fetching package bodies", async () => {
    const a = await actor(); const store = skills();
    const saved = await store.save(a.lease, "metadata", pack("正文不应进入目录", "catalog-stage"));
    const query = vi.spyOn(store.pool, "connect");
    const load = vi.spyOn(store, "load");
    const catalog = await store.catalog(a.ownerId);
    expect(catalog.find(item => item.assetId === saved.assetId)?.declaration).toMatchObject({ id: "catalog-stage", body: "" });
    expect(JSON.stringify(catalog)).not.toContain("正文不应进入目录");
    expect((await store.describe(a.ownerId, saved.assetId, 1)).manifest.body).toBe("");
    expect(load).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(2);
    query.mockRestore();
    await store.save(a.lease, "rename", { ...pack("新版", "catalog-stage"), files: [{ path: "SKILL.md", content: "---\nname: catalog-stage\ndescription: 新版用途\n---\n新版" }], assetId: saved.assetId, expectedVersion: 1 });
    expect((await store.describe(a.ownerId, saved.assetId, 1)).manifest.description).toBe("分析小说反派的方法");
  });
  it.each(["genre-无限流", `novel-source-${"source-".repeat(16)}v1`, "longform-writing"])("loads legacy %s snapshot bytes while new package validation stays strict", async id => {
    const a = await actor();
    const asset = (await pool().query("INSERT INTO asset(type,slug,title,summary,creator_user_id,visibility) VALUES('skill',$1,'旧技能','旧数据',$2,'private') RETURNING id,version", [id, a.ownerId])).rows[0];
    const body = id === "longform-writing" ? "" : "保持历史资产身份。";
    const files = [{ path: "SKILL.md", content: `---\nid: ${id}\nname: 旧技能\ndescription: 旧数据\n---\n${body}` }];
    await pool().query("INSERT INTO asset_version(asset_id,version,content) VALUES($1,1,$2)", [asset.id,
      createCapabilitySnapshot({ id: String(asset.id), version: 1, type: "skill", slug: id, title: "旧技能", summary: "旧数据" }, files)]);
    const loaded = await skills().load(a.ownerId, String(asset.id), 1);
    expect(loaded.manifest.id).toBe(id); expect(loaded.files).toEqual(files);
    await expect(skills().save(a.lease, "new-invalid", { files })).rejects.toMatchObject({ code: "INVALID_SKILL_PACKAGE" });
  });
  it("saves and associates one numeric asset ID atomically, preserving protected profile fields and retries", async () => {
    const a = await actor(); const protectedFields = { voice: "沉静", memoryDigest: { runIds: ["private-run"] }, realm: { private: true }, branch: { choices: [1] } };
    const uid = await persona(a.ownerId, "user", protectedFields);
    const input = { ...pack(), agentUid: uid };
    const [saved, replay] = await Promise.all([skills().save(a.lease, "bind-once", input), skills().save(a.lease, "bind-once", input)]);
    expect(replay).toEqual(saved);
    expect(await profile(uid)).toEqual({ ...protectedFields, skillAssetIds: [saved.assetId] });
    const other = await persona(a.ownerId);
    await expect(skills().save(a.lease, "bind-once", { ...input, agentUid: other })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(await profile(other)).toEqual({});
    await skills().save(a.lease, "update-bound", { ...pack("更新方法"), assetId: saved.assetId, expectedVersion: 1 });
    await skills().restore(a.lease, "restore-bound", { assetId: saved.assetId, expectedVersion: 2, restoreVersion: 1 });
    expect(await profile(uid)).toEqual({ ...protectedFields, skillAssetIds: [saved.assetId] });
    expect((await pool().query("SELECT count(*)::int AS n FROM asset WHERE creator_user_id=$1", [a.ownerId])).rows[0].n).toBe(1);
  });
  it("rejects foreign and unowned personas before creating assets and does not invent a binding", async () => {
    const a = await actor(); const owned = await persona(a.ownerId), foreign = await persona(randomUUID()), unowned = await persona(null, "tianmo");
    for (const agentUid of [foreign, unowned, `a_${randomUUID()}`]) {
      await expect(skills().save(a.lease, randomUUID(), { ...pack(), agentUid })).rejects.toMatchObject({ code: "NOT_YOUR_AGENT" });
      await expect(skills().assertAgentWriteable(a.ownerId, agentUid)).rejects.toMatchObject({ code: "NOT_YOUR_AGENT" });
    }
    expect((await pool().query("SELECT id FROM asset WHERE creator_user_id=$1", [a.ownerId])).rows).toEqual([]);
    await skills().save(a.lease, "unassociated", pack());
    expect(await profile(owned)).toEqual({});
  });
  it("checks actual written-book ownership and co-creator permission using the supplied pool", async () => {
    const owner = await actor(), collaborator = await actor(), viewer = await actor(); const bookId = `binding-${randomUUID()}`;
    await pool().query("INSERT INTO book(slug,title,config,owner_user_id) VALUES($1,'测试作品','{}',$2)", [bookId, owner.ownerId]);
    await pool().query("INSERT INTO book_member(book_id,user_id,role) VALUES($1,$2,'co_creator'),($1,$3,'viewer')", [bookId, collaborator.ownerId, viewer.ownerId]);
    const uid = await persona(owner.ownerId, `book:${bookId}`);
    await skills().assertAgentWriteable(collaborator.ownerId, uid);
    const saved = await skills().save(collaborator.lease, "co-create", { ...pack(), agentUid: uid });
    expect(await profile(uid)).toEqual({ skillAssetIds: [saved.assetId] });
    await expect(skills().setAgentSkillAssetIds(viewer.ownerId, uid, [])).rejects.toMatchObject({ code: "NOT_YOUR_AGENT" });
    const forged = await persona(viewer.ownerId, `book:${bookId}`);
    await expect(skills().assertAgentWriteable(viewer.ownerId, forged)).rejects.toMatchObject({ code: "NOT_YOUR_AGENT" });
    const unownedBook = `binding-${randomUUID()}`;
    await pool().query("INSERT INTO book(slug,title,config) VALUES($1,'无主测试作品','{}')", [unownedBook]);
    await expect(skills().assertAgentWriteable(owner.ownerId, await persona(owner.ownerId, `book:${unownedBook}`))).rejects.toMatchObject({ code: "NOT_YOUR_AGENT" });
  });
  it("resolves deconstruction source ownership through its graph and refuses forged agent owner metadata", async () => {
    const owner = await actor(), stranger = await actor(); const sourceId = `binding-${randomUUID()}`, graphId = `binding-${randomUUID()}`;
    await pool().query(`INSERT INTO tianwang_source(source_id,title,author,source_encoding,original_sha256,canonical_sha256,original_file_name,owner_user_id)
      VALUES($1,'测试母本','测试作者','utf-8',$2,$2,'fixture.txt',$3)`, [sourceId, "a".repeat(64), owner.ownerId]);
    await pool().query("INSERT INTO asset(type,slug,title,graph_id,creator_user_id) VALUES('book',$1,'测试拆书',$2,$3)", [sourceId, graphId, stranger.ownerId]);
    const direct = await persona(null, `book:${sourceId}`), mapped = await persona(stranger.ownerId, `book:${graphId}`);
    await skills().assertAgentWriteable(owner.ownerId, direct); await skills().assertAgentWriteable(owner.ownerId, mapped);
    await expect(skills().assertAgentWriteable(stranger.ownerId, mapped)).rejects.toMatchObject({ code: "NOT_YOUR_AGENT" });
  });
  it("validates existing enabled packages and public-ready rights before replacing only skillAssetIds", async () => {
    const a = await actor(); const saved = await skills().save(a.lease, "skill", pack());
    const uid = await persona(a.ownerId, "user", { memoryDigest: { private: true }, voice: "低沉" });
    for (const invalid of [["name"], ["0"], ["9223372036854775808"], [Number(saved.assetId)]]) await expect(skills().validateSkillAssetIds(a.ownerId, invalid)).rejects.toThrow();
    await expect(skills().validateSkillAssetIds(a.ownerId, ["9223372036854775807"])).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });
    await expect(skills().validateSkillAssetIds(a.ownerId, [saved.assetId], true)).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });
    expect(await skills().setAgentSkillAssetIds(a.ownerId, uid, [saved.assetId, saved.assetId])).toEqual({ agentUid: uid, skillAssetIds: [saved.assetId] });
    expect(await profile(uid)).toEqual({ memoryDigest: { private: true }, voice: "低沉", skillAssetIds: [saved.assetId] });
    await skills().setEnabled(a.ownerId, saved.assetId, false);
    await expect(skills().setAgentSkillAssetIds(a.ownerId, uid, [saved.assetId])).rejects.toMatchObject({ code: "SKILL_DISABLED" });
    await skills().setEnabled(a.ownerId, saved.assetId, true);
    await pool().query("UPDATE asset SET visibility='public',review_status='approved',lifecycle='building' WHERE id=$1", [saved.assetId]);
    await expect(skills().validateSkillAssetIds(a.ownerId, [saved.assetId], true)).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });
    await pool().query("UPDATE asset SET lifecycle='ready' WHERE id=$1", [saved.assetId]);
    expect(await skills().validateSkillAssetIds(a.ownerId, [saved.assetId], true)).toEqual([saved.assetId]);
    const stranger = randomUUID(); await expect(skills().validateSkillAssetIds(stranger, [saved.assetId], true)).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });
    await pool().query("UPDATE asset_version SET content='{}' WHERE asset_id=$1", [saved.assetId]);
    await expect(skills().validateSkillAssetIds(a.ownerId, [saved.assetId], true)).rejects.toMatchObject({ code: "SKILL_INTEGRITY" });
    await skills().setAgentSkillAssetIds(a.ownerId, uid, []);
    expect(await profile(uid)).toEqual({ memoryDigest: { private: true }, voice: "低沉", skillAssetIds: [] });
  });
  it("rolls back the entire save if an explicit binding is full or the updated skill remains disabled", async () => {
    const a = await actor(); const full = await persona(a.ownerId, "user", { skillAssetIds: Array.from({ length: 32 }, (_, i) => String(100000 + i)), memoryDigest: { private: true } });
    const prior = await profile(full);
    await expect(skills().save(a.lease, "too-many", { ...pack(), agentUid: full })).rejects.toThrow();
    expect(await profile(full)).toEqual(prior);
    expect((await pool().query("SELECT asset_id FROM agent_skill_operation WHERE run_id=$1", [a.lease.id])).rows).toEqual([]);
    expect((await pool().query("SELECT id FROM asset WHERE creator_user_id=$1", [a.ownerId])).rows).toEqual([]);
    const uid = await persona(a.ownerId); const saved = await skills().save(a.lease, "first", { ...pack(), agentUid: uid });
    await skills().setEnabled(a.ownerId, saved.assetId, false);
    await expect(skills().save(a.lease, "disabled-attach", { ...pack("不得保存"), assetId: saved.assetId, expectedVersion: 1, agentUid: uid })).rejects.toMatchObject({ code: "SKILL_DISABLED" });
    expect((await pool().query("SELECT version FROM asset WHERE id=$1", [saved.assetId])).rows[0].version).toBe(1);
    expect((await pool().query("SELECT version FROM asset_version WHERE asset_id=$1", [saved.assetId])).rows).toEqual([{ version: 1 }]);
    expect(await profile(uid)).toEqual({ skillAssetIds: [saved.assetId] });
  });
  it("keeps accessible advisor methods available without a subscription or after an old disable", async () => {
    const a = await actor();
    const ids: string[] = [];
    try {
      for (const [source, creator] of [["builtin", null], ["builtin", "foreign-owner"]] as const) {
        const row = (await pool().query(`INSERT INTO asset(type,slug,title,summary,creator_user_id,visibility,review_status,source,subtype,catalog_group)
          VALUES('skill',$1,'顾问','感情咨询',$2,'public','approved',$3,'builtin','strategist') RETURNING id`,
        [`advisor-${randomUUID()}`, creator, source])).rows[0];
        ids.push(String(row.id));
        await pool().query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'SKILL.md',$2)", [row.id,
          "---\nid: relationship-coach\nname: 顾问\ndescription: 感情咨询\ncatalogGroup: strategist\n---\n读取对白，再给建议。"]);
      }
      expect((await skills().catalog(a.ownerId)).some(skill => skill.assetId === ids[0])).toBe(true);
      await skills().installDefaults(a.ownerId);
      expect((await pool().query("SELECT asset_id FROM user_asset_subscription WHERE user_id=$1 AND asset_id=ANY($2::bigint[])", [a.ownerId, ids])).rows).toEqual([]);
      await skills().install(a.ownerId, ids[0]!);
      expect(await skills().catalog(a.ownerId)).toEqual(expect.arrayContaining([expect.objectContaining({ assetId: ids[0], catalogGroup: "strategist" })]));
      expect((await skills().load(a.ownerId, ids[0]!)).manifest.name).toBe("顾问");
      expect((await skills().load(a.ownerId, ids[1]!)).manifest.name).toBe("顾问");
      await pool().query("UPDATE asset SET visibility='private' WHERE id=$1", [ids[1]]);
      await expect(skills().load(a.ownerId, ids[1]!)).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });
      await skills().setEnabled(a.ownerId, ids[0]!, false);
      expect((await skills().catalog(a.ownerId)).some(skill => skill.assetId === ids[0])).toBe(true);
      expect((await skills().load(a.ownerId, ids[0]!)).manifest.name).toBe("顾问");
    } finally {
      await pool().query("DELETE FROM user_asset_subscription WHERE asset_id=ANY($1::bigint[])", [ids]);
      await pool().query("DELETE FROM asset_content WHERE asset_id=ANY($1::bigint[])", [ids]);
      await pool().query("DELETE FROM asset WHERE id=ANY($1::bigint[])", [ids]);
    }
  });

  it("loads and pins legacy plain-text packages without rewriting their original files", async () => {
    const a = await actor();
    const asset = (await pool().query("INSERT INTO asset(type,slug,title,summary,creator_user_id,visibility) VALUES('skill','legacy_method','旧反派方法','检查反派行动',$1,'private') RETURNING id", [a.ownerId])).rows[0];
    const assetId = String(asset.id), original = "\uFEFF# 反派方法\r\n\r\n先读 [依据](references/依据.md)，再分析反派。\r\n";
    const files = [{ path: "SKILL.md", content: original }, { path: "references/依据.md", content: "必须引用原文。" }];
    await expect(skills().save(a.lease, "unvalidated-new-skill", { files })).rejects.toMatchObject({ code: "INVALID_SKILL_PACKAGE" });
    for (const file of files) await pool().query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,$2,$3)", [assetId, file.path, file.content]);
    const pinned = await skills().pinSelection(a.lease, assetId);
    expect(pinned.files).toEqual(files);
    expect(pinned.manifest).toMatchObject({ id: `asset-${assetId}`, name: "旧反派方法", description: "检查反派行动" });
    await pool().query("INSERT INTO user_asset_subscription(user_id,asset_id,enabled) VALUES($1,$2,true)", [a.ownerId, assetId]);
    expect((await skills().load(a.ownerId, assetId, 1)).packageHash).toBe(pinned.packageHash);
    const updated = await skills().save(a.lease, "upgrade-legacy", { ...pack("新版标准方法", `asset-${assetId}`), assetId, expectedVersion: 1 });
    expect(updated.version).toBe(2);
    expect((await skills().load(a.ownerId, assetId, 1)).files).toEqual(files);
    expect((await skills().pinSelection(a.lease, assetId)).packageHash).toBe(pinned.packageHash);
    await skills().restore(a.lease, "restore-legacy", { assetId, expectedVersion: 2, restoreVersion: 1 });
    expect((await skills().load(a.ownerId, assetId, 3)).files).toEqual(files);
    expect((await pool().query("SELECT content FROM asset_content WHERE asset_id=$1 AND path='SKILL.md'", [assetId])).rows[0].content).toBe(original);
    await pool().query("UPDATE asset_version SET content=jsonb_set(content,'{legacyManifest,name}', '\"changed\"') WHERE asset_id=$1 AND version=1", [assetId]);
    await expect(skills().load(a.ownerId, assetId, 1)).rejects.toMatchObject({ code: "SKILL_INTEGRITY" });
  });
  it("rejects malformed legacy frontmatter and opaque historical payloads without reading the latest version instead", async () => {
    const a = await actor(); const assetId = (await pool().query("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES('skill','broken-legacy','旧技能',$1,'private') RETURNING id", [a.ownerId])).rows[0].id;
    await pool().query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'SKILL.md',$2)", [assetId, "---\nname: [broken\n---\n不应作为纯正文加载。"]);
    await expect(skills().pinSelection(a.lease, String(assetId))).rejects.toMatchObject({ code: "INVALID_SKILL_PACKAGE" });
    await pool().query("UPDATE asset_content SET content='有效的旧正文。' WHERE asset_id=$1", [assetId]);
    await pool().query("INSERT INTO asset_version(asset_id,version,content) VALUES($1,1,$2)", [assetId, { body: "历史勘误片段，不是完整包" }]);
    await expect(skills().pinSelection(a.lease, String(assetId))).rejects.toMatchObject({ code: "SKILL_INTEGRITY" });
  });
  it("loads the same versioned legacy bytes through the existing session loader and refreshes disabled subscriptions", async () => {
    const a = await actor(); const assetId = String((await pool().query("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES('skill','old-plain','旧方法',$1,'private') RETURNING id", [a.ownerId])).rows[0].id);
    await pool().query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'SKILL.md','旧版正文，分析伏笔。')", [assetId]);
    await pool().query("INSERT INTO user_asset_subscription(user_id,asset_id,enabled) VALUES($1,$2,true)", [a.ownerId, assetId]);
    setCredentialResolver({ hasIdentity: () => true, userId: () => a.ownerId, apiKey: async () => null });
    try {
      const loaded = await loadConfiguredCapabilitySkills();
      expect(loaded.diagnostics).toEqual([]);
      expect(loaded.skills).toEqual([expect.objectContaining({ assetId, version: 1, source: "db", id: "old-plain", body: "" })]);
      expect((await loaded.loadSkill!(loaded.skills[0]!)).body).toBe("旧版正文，分析伏笔。");
      const updated = await skills().save(a.lease, "upgrade", { ...pack("标准版正文", "old-plain"), assetId, expectedVersion: 1 });
      const refreshed = await loadConfiguredCapabilitySkills();
      expect(refreshed.skills[0]).toMatchObject({ assetId, version: 2, body: "" });
      expect(await refreshed.loadSkill!(refreshed.skills[0]!)).toMatchObject({ packageHash: updated.packageHash, body: "标准版正文" });
      await skills().setEnabled(a.ownerId, assetId, false);
      expect((await loadConfiguredCapabilitySkills()).skills).toEqual([]);
    } finally { setCredentialResolver(null); }
  });
  it("discovers metadata, loads real instructions and reads only the requested resource version", async () => {
    const a = await actor(); const saved = await skills().save(a.lease, "save", pack("先读本次小说，再分析反派。"));
    const tools = createGeneralSkillReadTools(skills(), a.ownerId);
    const invoke = async (name: string, input: unknown) => (await tools.find(cap => cap.tool.name === name)!.tool.execute(randomUUID(), input)).details as any;
    const listed = await invoke("list_skills", { query: "反派" });
    expect(listed.skills).toContainEqual(expect.objectContaining({ assetId: saved.assetId, version: 1 }));
    expect(JSON.stringify(listed)).not.toContain("先读本次小说");
    const loaded = await invoke("load_skill", { assetId: saved.assetId, version: 1 });
    expect(loaded).not.toHaveProperty("evolution");
    expect(loaded.instructions).toContain("先读本次小说"); expect(loaded.resources).toEqual([expect.objectContaining({ path: "references/反派.md" })]);
    await skills().save(a.lease, "update", { ...pack("新版方法"), assetId: saved.assetId, expectedVersion: 1 });
    expect((await invoke("load_skill", { assetId: saved.assetId, version: 1 })).instructions).toContain("先读本次小说");
    const resource = await invoke("read_skill_resource", { assetId: saved.assetId, version: 1, path: "references/反派.md", maxChars: 3 });
    expect(resource).toMatchObject({ content: "目标、", truncated: true, nextCursor: 3, packageHash: saved.packageHash });
    await skills().setEnabled(a.ownerId, saved.assetId, false);
    expect((await invoke("list_skills", {})).skills).toEqual([]);
    expect(await invoke("load_skill", { assetId: saved.assetId, version: 1 })).toMatchObject({ instructions: expect.any(String) });
  });
  it("atomically saves the complete private package, version snapshot and enabled author subscription", async () => {
    const a = await actor(); const saved = await skills().save(a.lease, "save", pack());
    const asset = (await pool().query("SELECT * FROM asset WHERE id=$1", [saved.assetId])).rows[0];
    expect(asset).toMatchObject({ visibility: "private", review_status: "pending", creator_user_id: a.ownerId, version: 1 });
    const files = (await pool().query("SELECT path FROM asset_content WHERE asset_id=$1", [saved.assetId])).rows;
    expect(files.map(row => row.path).sort()).toEqual(["SKILL.md", "references/反派.md"]);
    expect((await pool().query("SELECT enabled FROM user_asset_subscription WHERE user_id=$1 AND asset_id=$2", [a.ownerId, saved.assetId])).rows[0].enabled).toBe(true);
    const loaded = await skills().load(a.ownerId, saved.assetId, 1);
    expect(loaded.packageHash).toBe(saved.packageHash); expect(loaded.files).toEqual(pack().files); expect(loaded.manifest.id).toBe("antagonist-analysis");
    expect(await skills().catalog(a.ownerId)).toContainEqual(expect.objectContaining({ assetId: saved.assetId, version: 1 }));
  });
  it("keeps same-name authors separate and refuses unowned or disabled skill access", async () => {
    const a = await actor(), b = await actor();
    const one = await skills().save(a.lease, "save", pack("作者A")), two = await skills().save(b.lease, "save", pack("作者B"));
    expect(one.assetId).not.toBe(two.assetId);
    await expect(skills().load(b.ownerId, one.assetId, 1)).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });
    await expect(skills().save(b.lease, "steal", { ...pack(), assetId: one.assetId, expectedVersion: 1 })).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });
    await skills().setEnabled(a.ownerId, one.assetId, false);
    const catalog = await skills().catalog(a.ownerId);
    expect(catalog.find(skill => skill.assetId === one.assetId)).toMatchObject({ enabled: false });
    expect(catalog.some(skill => skill.assetId === two.assetId)).toBe(false);
    await expect(skills().load(a.ownerId, one.assetId, 1)).rejects.toMatchObject({ code: "SKILL_DISABLED" });
    await skills().setEnabled(a.ownerId, one.assetId, true); expect((await skills().load(a.ownerId, one.assetId, 1)).manifest.body).toBe("作者A");
  });
  it("does not expose new private skills through the legacy subscription or catalog paths", async () => {
    const a = await actor(), b = await actor(); const saved = await skills().save(a.lease, "save", pack("私有原文"));
    await expect(subscribeCapability({ userId: b.ownerId, assetId: saved.assetId })).rejects.toMatchObject({ code: "CAPABILITY_FORBIDDEN", httpStatus: 403 });
    await pool().query("INSERT INTO user_asset_subscription(user_id,asset_id,enabled) VALUES($1,$2,true)", [b.ownerId, saved.assetId]);
    expect(await listSubscribed({ userId: b.ownerId, type: "skill" })).toEqual([]);
    await pool().query("UPDATE asset SET visibility='public',review_status='approved' WHERE id=$1", [saved.assetId]);
    await subscribeCapability({ userId: b.ownerId, assetId: saved.assetId });
    expect(await listSubscribed({ userId: b.ownerId, type: "skill" })).toContainEqual(expect.objectContaining({ assetId: saved.assetId }));
    await pool().query("UPDATE asset SET visibility='private' WHERE id=$1", [saved.assetId]);
    expect(await listSubscribed({ userId: b.ownerId, type: "skill" })).toEqual([]);
    await expect(skills().load(b.ownerId, saved.assetId, 1)).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });
  });
  it("replays exactly one save after a lost receipt and detects changed input", async () => {
    const a = await actor(); const call = randomUUID();
    const [one, two] = await Promise.all([skills().save(a.lease, call, pack()), skills().save(a.lease, call, pack())]);
    expect(one).toEqual(two);
    expect((await pool().query("SELECT count(*)::int AS n FROM asset WHERE creator_user_id=$1", [a.ownerId])).rows[0].n).toBe(1);
    await expect(skills().save(a.lease, call, pack("替换输入"))).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(skills().save(a.lease, "another", pack())).rejects.toMatchObject({ code: "SKILL_ALREADY_EXISTS" });
  });
  it("preserves pinned versions and restores old files as a new monotonically increasing version", async () => {
    const a = await actor(); const first = await skills().save(a.lease, "one", pack("第一版"));
    const next = await skills().save(a.lease, "two", { files: pack("第二版").files.slice(0, 1), assetId: first.assetId, expectedVersion: 1 });
    expect(next.version).toBe(2); expect((await skills().load(a.ownerId, first.assetId, 1)).files).toHaveLength(2);
    expect((await skills().load(a.ownerId, first.assetId, 2)).files).toHaveLength(1);
    const restored = await skills().restore(a.lease, "restore", { assetId: first.assetId, expectedVersion: 2, restoreVersion: 1 });
    expect(restored.version).toBe(3); expect(restored.packageHash).toBe(first.packageHash);
    expect((await skills().load(a.ownerId, first.assetId, 2)).manifest.body).toBe("第二版");
    expect(await skills().restore(a.lease, "restore", { assetId: first.assetId, expectedVersion: 2, restoreVersion: 1 })).toEqual(restored);
    expect((await skills().load(a.ownerId, first.assetId)).files).toHaveLength(2);
  });
  it("allows only one concurrent editor for an expected version", async () => {
    const a = await actor(), b = await actor(a.ownerId); const saved = await skills().save(a.lease, "one", pack());
    const result = await Promise.allSettled([skills().save(a.lease, "edit-a", { ...pack("A"), assetId: saved.assetId, expectedVersion: 1 }),
      skills().save(b.lease, "edit-b", { ...pack("B"), assetId: saved.assetId, expectedVersion: 1 })]);
    expect(result.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(result.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "SKILL_VERSION_CONFLICT" } });
    expect((await skills().load(a.ownerId, saved.assetId)).version).toBe(2);
  });
  it("keeps a run binding through updates, restores and checkpoint writes until an explicit version switch", async () => {
    const a = await actor(); const first = await skills().save(a.lease, "one", pack("固定第一版"));
    const pinned = await skills().pinSelection(a.lease, first.assetId);
    expect(pinned).toMatchObject({ ...first, manifest: { body: "固定第一版" } });
    await skills().save(a.lease, "two", { ...pack("更新第二版"), assetId: first.assetId, expectedVersion: 1 });
    await a.store.saveRunCheckpoint(a.lease, { messages: [] });
    expect((await skills().pinSelection(a.lease, first.assetId)).version).toBe(1);
    await skills().restore(a.lease, "restore", { assetId: first.assetId, expectedVersion: 2, restoreVersion: 1 });
    expect((await skills().pinSelection(a.lease, first.assetId)).version).toBe(1);
    expect((await skills().pinSelection(a.lease, first.assetId, 2)).manifest.body).toBe("更新第二版");
    await expect(skills().pinSelection(a.lease, first.assetId, 99)).rejects.toMatchObject({ code: "SKILL_VERSION_NOT_FOUND" });
    expect((await skills().pinSelection(a.lease, first.assetId)).version).toBe(2);
    const checkpoint = (await pool().query("SELECT checkpoint FROM agent_run WHERE slug=$1", [a.lease.id])).rows[0].checkpoint;
    expect(checkpoint).toEqual({ messages: [], skillSelections: [{ assetId: first.assetId, version: 2, packageHash: (await skills().load(a.ownerId, first.assetId, 2)).packageHash }] });
    await a.store.requestCancel(a.ownerId, a.lease.id);
    await expect(skills().pinSelection(a.lease, first.assetId)).rejects.toMatchObject({ code: "LEASE_LOST" });
  });
  it("rolls back an interrupted complete-file replacement and retains the old version", async () => {
    const a = await actor(); const saved = await skills().save(a.lease, "one", pack("原文件"));
    const trigger = `skill_test_${randomUUID().replaceAll("-", "")}`;
    await pool().query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.path='fail-here.txt' THEN RAISE EXCEPTION 'injected content failure'; END IF; RETURN NEW; END $$`);
    await pool().query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON asset_content FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    try {
      await expect(skills().save(a.lease, "interrupted", { files: [...pack("未提交版本").files, { path: "fail-here.txt", content: "fail" }], assetId: saved.assetId, expectedVersion: 1 })).rejects.toThrow("injected content failure");
      expect((await skills().load(a.ownerId, saved.assetId)).manifest.body).toBe("原文件");
      expect((await pool().query("SELECT version FROM asset WHERE id=$1", [saved.assetId])).rows[0].version).toBe(1);
      expect((await pool().query("SELECT version FROM asset_version WHERE asset_id=$1", [saved.assetId])).rows).toEqual([{ version: 1 }]);
      await expect(skills().save(a.lease, "interrupted-create", { files: [...pack("新技能", "new-skill").files, { path: "fail-here.txt", content: "fail" }] })).rejects.toThrow("injected content failure");
      expect((await pool().query("SELECT count(*)::int AS n FROM asset WHERE creator_user_id=$1", [a.ownerId])).rows[0].n).toBe(1);
      expect((await pool().query("SELECT count(*)::int AS n FROM agent_skill_operation WHERE owner_id=$1", [a.ownerId])).rows[0].n).toBe(1);
    } finally { await pool().query(`DROP TRIGGER ${trigger} ON asset_content`); await pool().query(`DROP FUNCTION ${trigger}()`); }
  });
  it("refuses a cancelled lease and corrupt historical snapshot rather than fabricating a version", async () => {
    const a = await actor(); const saved = await skills().save(a.lease, "one", pack());
    await pool().query("UPDATE asset_version SET content=jsonb_set(content,'{packageHash}','\"broken\"') WHERE asset_id=$1 AND version=1", [saved.assetId]);
    await expect(skills().load(a.ownerId, saved.assetId, 1)).rejects.toMatchObject({ code: "SKILL_INTEGRITY" });
    await a.store.requestCancel(a.ownerId, a.lease.id);
    await expect(skills().save(a.lease, "cancelled", pack("新内容", "another-method"))).rejects.toMatchObject({ code: "LEASE_LOST" });
  });
});
