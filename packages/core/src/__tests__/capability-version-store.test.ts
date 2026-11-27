import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { upsertCapability, readCapabilityFiles } from "../db/capability-store.js";
import { requirePool } from "../db/pool.js";
import { SkillLoader } from "../db/skill-loader.js";
import { GeneralAgentStore } from "../db/general-agent-store.js";

const files = (value: string) => [{ path: "SKILL.md", content: `# 旧方法\n读取 [依据](references/依据.md)。\n${value}` }, { path: "references/依据.md", content: value }];
const input = () => ({ type: "skill" as const, id: `method-${randomUUID()}`, title: "旧方法", summary: "分析反派", creatorUserId: randomUUID(), visibility: "private" as const });

it("preserves non-Skill capability files without imposing a SKILL.md manifest", async () => {
  const base = { ...input(), type: "agent" as const };
  const original = [{ path: "template.md", content: "角色模板正文。" }];
  const assetId = (await upsertCapability({ ...base, files: original }))!;
  await upsertCapability({ ...base, title: "新版模板", files: [{ path: "template.md", content: "新模板。" }] });
  const archived = (await requirePool().query("SELECT content FROM asset_version WHERE asset_id=$1 AND version=1", [assetId])).rows[0].content;
  expect(archived).toMatchObject({ format: "skoob-capability-files-v1", asset: { id: assetId, type: "agent", version: 1 }, files: original });
  expect(await readCapabilityFiles(assetId)).toEqual([{ path: "template.md", content: "新模板。" }]);
});

it("atomically preserves complete old versions through legacy file and metadata updates", async () => {
  const base = input(); const assetId = (await upsertCapability({ ...base, files: files("第一版") }))!;
  await requirePool().query("INSERT INTO user_asset_subscription(user_id,asset_id,enabled) VALUES($1,$2,true)", [base.creatorUserId, assetId]);
  await upsertCapability({ ...base, title: "新名称", files: files("第二版") });
  const store = new SkillLoader(requirePool());
  expect((await store.load(base.creatorUserId, assetId, 1)).files).toEqual(files("第一版"));
  expect((await store.load(base.creatorUserId, assetId, 1)).manifest.name).toBe("旧方法");
  expect((await store.load(base.creatorUserId, assetId, 2)).manifest.name).toBe("新名称");
  await upsertCapability({ ...base, title: "仅改标题" });
  expect(await readCapabilityFiles(assetId)).toEqual(files("第二版"));
  expect((await store.load(base.creatorUserId, assetId, 3)).manifest.name).toBe("仅改标题");
  expect((await requirePool().query("SELECT version FROM asset_version WHERE asset_id=$1 ORDER BY version", [assetId])).rows).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }]);
});

it("rolls back both a new asset and an update when complete-file persistence fails", async () => {
  const base = input(); const assetId = (await upsertCapability({ ...base, files: files("原版") }))!;
  const trigger = `cap_fail_${randomUUID().replaceAll("-", "")}`;
  await requirePool().query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.path='fail-capability.txt' THEN RAISE EXCEPTION 'injected capability failure'; END IF; RETURN NEW; END $$`);
  await requirePool().query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON asset_content FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
  try {
    const broken = [...files("不应提交"), { path: "fail-capability.txt", content: "failure" }];
    await expect(upsertCapability({ ...base, title: "不应改名", files: broken })).rejects.toThrow("injected capability failure");
    expect(await readCapabilityFiles(assetId)).toEqual(files("原版"));
    expect((await requirePool().query("SELECT title,version FROM asset WHERE id=$1", [assetId])).rows[0]).toEqual({ title: "旧方法", version: 1 });
    const fresh = input();
    await expect(upsertCapability({ ...fresh, files: broken })).rejects.toThrow("injected capability failure");
    expect((await requirePool().query("SELECT id FROM asset WHERE slug=$1 AND creator_user_id=$2", [fresh.id, fresh.creatorUserId])).rows).toEqual([]);
    expect((await requirePool().query("SELECT version FROM asset_version WHERE asset_id=$1", [assetId])).rows).toEqual([{ version: 1 }]);
  } finally {
    await requirePool().query(`DROP TRIGGER ${trigger} ON asset_content`);
    await requirePool().query(`DROP FUNCTION ${trigger}()`);
  }
});

it("serializes concurrent legacy editors so every version contains one complete package", async () => {
  const base = input(); const assetId = (await upsertCapability({ ...base, files: files("原版") }))!;
  await requirePool().query("INSERT INTO user_asset_subscription(user_id,asset_id,enabled) VALUES($1,$2,true)", [base.creatorUserId, assetId]);
  expect(await Promise.all([upsertCapability({ ...base, files: files("编辑A") }), upsertCapability({ ...base, files: files("编辑B") })])).toEqual([assetId, assetId]);
  const store = new SkillLoader(requirePool());
  const versions = await Promise.all([store.load(base.creatorUserId, assetId, 2), store.load(base.creatorUserId, assetId, 3)]);
  expect(new Set(versions.map(version => version.files[1]!.content))).toEqual(new Set(["编辑A", "编辑B"]));
  for (const version of versions) expect(version.files[0]!.content).toContain(version.files[1]!.content);
});

it("does not treat an altered complete-file snapshot as a valid historical version", async () => {
  const base = input(); const assetId = (await upsertCapability({ ...base, files: files("原版") }))!;
  await requirePool().query("INSERT INTO user_asset_subscription(user_id,asset_id,enabled) VALUES($1,$2,true)", [base.creatorUserId, assetId]);
  await upsertCapability({ ...base, files: files("最新版") });
  await requirePool().query("UPDATE asset_version SET content=jsonb_set(content,'{files,0,content}', '\"changed\"') WHERE asset_id=$1 AND version=1", [assetId]);
  await expect(new SkillLoader(requirePool()).load(base.creatorUserId, assetId, 1)).rejects.toMatchObject({ code: "SKILL_INTEGRITY" });
  const newest = (await requirePool().query("SELECT content FROM asset_version WHERE asset_id=$1 AND version=2", [assetId])).rows[0].content;
  await requirePool().query("UPDATE asset_version SET content=$2 WHERE asset_id=$1 AND version=1", [assetId, newest]);
  await expect(new SkillLoader(requirePool()).load(base.creatorUserId, assetId, 1)).rejects.toMatchObject({ code: "SKILL_INTEGRITY" });
});

it("interoperates with general Skill updates and restores while preserving pinned files and disabled subscriptions", async () => {
  const base = input(); const assetId = (await upsertCapability({ ...base, files: files("第一版") }))!;
  await requirePool().query("INSERT INTO user_asset_subscription(user_id,asset_id,enabled) VALUES($1,$2,true)", [base.creatorUserId, assetId]);
  const runs = new GeneralAgentStore(requirePool());
  const { sessionId } = await runs.createSession(base.creatorUserId, randomUUID());
  const { runId } = await runs.submitMessage(base.creatorUserId, { messageId: randomUUID(), sessionId, parts: [{ type: "text", text: "更新方法" }],
    model: { service: "fixture", model: "fixture" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
  const lease = (await runs.claimRun(runId, "interop-worker", 60000))!;
  const store = new SkillLoader(requirePool()); const pinned = await store.pinSelection(lease, assetId);
  const modern = [{ path: "SKILL.md", content: `---\nname: ${base.id}\ndescription: 新方法\n---\n标准第二版。` }];
  await store.save(lease, "modern-edit", { assetId, expectedVersion: 1, files: modern });
  await upsertCapability({ ...base, files: files("第三版") });
  expect((await store.pinSelection(lease, assetId)).packageHash).toBe(pinned.packageHash);
  expect((await store.load(base.creatorUserId, assetId, 2)).files).toEqual(modern);
  await store.setEnabled(base.creatorUserId, assetId, false);
  await store.restore(lease, "restore-first", { assetId, expectedVersion: 3, restoreVersion: 1 });
  await upsertCapability({ ...base, title: "标题更新" });
  expect((await requirePool().query("SELECT enabled FROM user_asset_subscription WHERE user_id=$1 AND asset_id=$2", [base.creatorUserId, assetId])).rows[0].enabled).toBe(false);
  await store.setEnabled(base.creatorUserId, assetId, true);
  expect((await store.load(base.creatorUserId, assetId, 5)).files).toEqual(files("第一版"));
  expect((await store.load(base.creatorUserId, assetId, 3)).files).toEqual(files("第三版"));
});
