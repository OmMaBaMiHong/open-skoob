import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { requirePool, syncUserFromSub2api, saveBook } from "@skoob/core/db";
import { ensurePromptLibrary, updatePromptLibrary, type NovelCreationIntent } from "@skoob/core";
import { authorizeGeneralCreation } from "./creation-access.js";
import { createPgCatalogSchema, type PgCatalogSchema } from "../test-helpers/pg-store.js";

let pg: PgCatalogSchema;
beforeAll(async () => { pg = await createPgCatalogSchema("creation_access"); }, 60_000);
afterAll(async () => { await pg.cleanup(); });

const intent: NovelCreationIntent = { title: "雨桥", genre: "悬疑", instruction: "创作雨桥悬疑小说", platform: "qidian", language: "zh",
  targetChapters: 10, chapterWordCount: 2000, templateIds: [], strategy: "fast", model: { service: "fixture", model: "fixture" } };
async function user() {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  const owner = randomUUID(); await syncUserFromSub2api({ id: owner }); return owner;
}
it("allows fast creation for an active account without inventing simulation membership", async () => {
  const owner = await user(); await expect(authorizeGeneralCreation(owner, intent)).resolves.toBeUndefined();
  await expect(authorizeGeneralCreation(owner, { ...intent, strategy: "simulate" })).rejects.toMatchObject({ code: "MEMBERSHIP_REFRESH_REQUIRED" });
});
it("restores an owner's persisted resource snapshot without granting another book or user access", async () => {
  const owner = await user();
  const other = await user();
  const bookId = `template-snapshot-${randomUUID()}`;
  const id = "template-resource:922337203685477580:1";
  await saveBook({ id: bookId, title: "快照恢复", templateIds: [id], templateResourceSnapshots: [{ id, content: "已授权并固定的正文" }] }, owner);
  await expect(authorizeGeneralCreation(owner, { ...intent, templateIds: [id] }, bookId)).resolves.toBeUndefined();
  await expect(authorizeGeneralCreation(other, { ...intent, templateIds: [id] }, bookId)).rejects.toMatchObject({ status: 404 });
  await expect(authorizeGeneralCreation(owner, { ...intent, templateIds: [id] })).rejects.toMatchObject({ status: 404 });
});
it("requires an enabled entitlement and a unexpired owner-specific subscription for simulation", async () => {
  const owner = await user(); const group = Math.floor(Math.random() * 1_000_000_000) + 1000; const pool = requirePool();
  await pool.query("INSERT INTO membership_group(group_id,name,entitlements,enabled) VALUES($1,'general-test',$2,true)", [group, ["world.simulate"]]);
  const subscription = { id: 1, groupId: group, status: "active", expiresAt: new Date(Date.now() + 3600000).toISOString() };
  await pool.query("INSERT INTO membership_snapshot(user_id,subscriptions,synced_at) VALUES($1,$2,now())", [owner, JSON.stringify([subscription])]);
  await expect(authorizeGeneralCreation(owner, { ...intent, strategy: "simulate" })).resolves.toBeUndefined();
  await pool.query("UPDATE membership_group SET enabled=false WHERE group_id=$1", [group]);
  await expect(authorizeGeneralCreation(owner, { ...intent, strategy: "simulate" })).rejects.toMatchObject({ code: "MEMBER_REQUIRED" });
  await pool.query("UPDATE membership_group SET enabled=true WHERE group_id=$1", [group]);
  await pool.query("UPDATE membership_snapshot SET synced_at=now()-interval '6 minutes' WHERE user_id=$1", [owner]);
  await expect(authorizeGeneralCreation(owner, { ...intent, strategy: "simulate" })).resolves.toBeUndefined();
  await pool.query("UPDATE membership_snapshot SET subscriptions=$2 WHERE user_id=$1", [owner, JSON.stringify([{ ...subscription, expiresAt: new Date(Date.now()-1000).toISOString() }])]);
  await expect(authorizeGeneralCreation(owner, { ...intent, strategy: "simulate" })).rejects.toMatchObject({ code: "MEMBER_REQUIRED" });
});
it("rejects another user's private template until an enabled subscription grants access", async () => {
  const owner = await user(); const slug = `private-template-${randomUUID()}`; const pool = requirePool();
  const asset = await pool.query("INSERT INTO asset(type,slug,title,creator_user_id,visibility,version) VALUES('skill',$1,'模板',$2,'private',1) RETURNING id", [slug, randomUUID()]);
  await expect(authorizeGeneralCreation(owner, { ...intent, templateIds: [slug] })).rejects.toMatchObject({ code: "TEMPLATE_FORBIDDEN" });
  await pool.query("INSERT INTO user_asset_subscription(user_id,asset_id,source,enabled) VALUES($1,$2,'user',true)", [owner, asset.rows[0].id]);
  await expect(authorizeGeneralCreation(owner, { ...intent, templateIds: [slug] })).resolves.toBeUndefined();
});


it("authorizes enabled public prompt templates without graph subscriptions and never writes book selections", async () => {
  const owner = await user();
  await ensurePromptLibrary();
  const id = `transport-${randomUUID()}`;
  await updatePromptLibrary(library => library.templates.push({ id, business: "writing", step: "worldview", name: "transport-test", description: "", content: "test", tags: [], enabled: true, isDefault: false }));
  const selected: NovelCreationIntent = { ...intent, promptRefs: [{ kind: "prompt-template", id }] };
  const before = (await requirePool().query("SELECT count(*)::int AS n FROM book_prompt_selection")).rows[0].n;
  await expect(authorizeGeneralCreation(owner, selected)).resolves.toBeUndefined();
  expect((await requirePool().query("SELECT count(*)::int AS n FROM book_prompt_selection")).rows[0].n).toBe(before);
  await expect(authorizeGeneralCreation(owner, { ...intent, promptRefs: [{ kind: "prompt-template-once", id: "missing-template" }] })).rejects.toThrow("停用或不存在");
  await expect(authorizeGeneralCreation(owner, { ...selected, promptRefs: [...selected.promptRefs!, { kind: "prompt-template-once", id }] })).rejects.toThrow("只能选择一个模板");
  await updatePromptLibrary(library => { library.templates.find(template => template.id === id)!.enabled = false; });
  await expect(authorizeGeneralCreation(owner, selected)).rejects.toThrow("停用或不存在");
});


it("authorizes a selected cloud source through the same authenticated loader instead of the local skill table", async () => {
  const owner = await user(); let seen: string[] = [];
  const selected = { ...intent, templateIds: ["cloud:母本"] };
  await expect(authorizeGeneralCreation(owner, selected, undefined, async (reader, ref) => { seen = [reader, ref]; })).resolves.toBeUndefined();
  expect(seen).toEqual([owner, "cloud:母本"]);
  await expect(authorizeGeneralCreation(owner, selected, undefined, async () => { throw new Error("cloud denied"); })).rejects.toThrow("cloud denied");
});
