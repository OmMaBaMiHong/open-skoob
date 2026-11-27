import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { requirePool, syncUserFromSub2api, upsertUserAvatar, upsertCapability } from "@skoob/core/db";
import { generalTextResult, readGoutoujunshiPackage, type AgentMessageInput, type GeneralCapability } from "@skoob/core";
import { saveTemplateResource } from "../template-resource-store.js";
import { GeneralAgentService } from "./service.js";
import { currentIdentity } from "../auth-context.js";
import { createPgCatalogSchema, type PgCatalogSchema } from "../test-helpers/pg-store.js";

let service: GeneralAgentService;
let root: string;
let pg: PgCatalogSchema;
const fixtureOwners: string[] = [];
beforeAll(async () => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  pg = await createPgCatalogSchema("general_service");
  expect((await pg.pool.query("SELECT current_schema() AS schema")).rows[0].schema).toBe(pg.schema);
  root = await mkdtemp(join(tmpdir(), "skoob-general-service-"));
  service = new GeneralAgentService(requirePool(), root, { resolve: async () => { throw new Error("No model call in service assembly tests"); } });
}, 60000);
afterAll(async () => {
  await service.stop();
  const runs = await requirePool().query("SELECT slug AS id,owner_id FROM agent_run WHERE owner_id=ANY($1::text[]) AND status NOT IN ('succeeded','failed','cancelled')", [fixtureOwners]);
  for (const run of runs.rows) await service.store.requestCancel(run.owner_id, run.id);
  if (root) await rm(root, { recursive: true, force: true });
  await pg?.cleanup();
});
async function session() {
  const owner = randomUUID();
  fixtureOwners.push(owner);
  return { owner, sessionId: (await service.store.createSession(owner, randomUUID())).sessionId };
}
function input(sessionId: string, selectedSkillAssetIds: string[] = []): AgentMessageInput {
  return { sessionId, messageId: randomUUID(), parts: [{ type: "text", text: "使用所选技能分析材料" }], model: { service: "fixture", model: "fixture" },
    selectedSkillAssetIds, selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" };
}
async function skill(owner: string) {
  const db = requirePool();
  const result = await db.query("INSERT INTO asset(type,slug,title,creator_user_id,visibility,version) VALUES('skill',$1,'原创拆解技能',$2,'private',1) RETURNING id", [randomUUID(), owner]);
  const id = String(result.rows[0].id);
  await db.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'SKILL.md',$2)", [id, "请检查伏笔是否在红色船灯处回收。"]);
  await db.query("INSERT INTO user_asset_subscription(user_id,asset_id,enabled) VALUES($1,$2,true)", [owner, id]);
  return id;
}
async function persona(owner: string, skillAssetIds?: string[], type: "agent" | "setting" = "agent") {
  const sourceId = randomUUID();
  const result = await requirePool().query("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES($1,$2,'所选分身或设定',$3,'private') RETURNING id::text", [type, sourceId, owner]);
  const id = result.rows[0].id;
  await requirePool().query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'template-resource.json',$2)", [id,
    JSON.stringify({ schemaVersion: 1, type, sourceId, name: "所选分身或设定", summary: "根据原文提供判断依据。", applicability: "适用于带有调查线索的小说。",
      content: "所选分身保留自己的判断边界。", tags: [], source: {}, ...(skillAssetIds ? { profile: { skillAssetIds } } : {}) })]);
  return id;
}

async function instructions(prepared: Awaited<ReturnType<GeneralAgentService["prepare"]>>, assetId: string, version: number) {
  const result = await prepared.capabilities.find(cap => cap.tool.name === "load_skill")!.tool.execute("activate", { assetId, version });
  return (result.details as { instructions: string }).instructions;
}

it("personal methods follow original Skill permissions without blocking an unselected conversation", async () => {
  const { owner, sessionId } = await session();
  await syncUserFromSub2api({ id: owner });
  const avatar = await upsertUserAvatar({ userId: owner, name: "本人化身", persona: "本人设定" });
  const assetId = await skill(owner);
  await service.skills.setAgentSkillAssetIds(owner, avatar.uid, [assetId]);
  const message = input(sessionId);
  const run = await service.store.submitMessage(owner, message);
  const lease = (await service.store.claimRun(run.runId, "personal-method", 60000))!;
  const prepared = await service.prepare(lease, message);
  expect(prepared.systemPrompt).not.toContain("红色船灯");
  expect(await instructions(prepared, assetId, 1)).toContain("红色船灯");
  expect((await service.prepare(lease, { ...message, selectedSkillAssetIds: [assetId] })).systemPrompt).toContain(`"assetId":"${assetId}"`);
  await service.skills.setEnabled(owner, assetId, false);
  expect((await service.prepare(lease, message)).systemPrompt).not.toContain(`"assetId":"${assetId}"`);
  expect((await service.prepare(lease, { ...message, selectedSkillAssetIds: [assetId] })).systemPrompt).not.toContain(`"assetId":"${assetId}"`);
});

it("adds delegation after original tools and reference context without excluding creation mode", async () => {
  const { owner, sessionId } = await session(); const message = { ...input(sessionId), creationMode: "conversation" as const,
    capabilityRefs: [{ kind: "source", id: "selected-source" }] };
  const { runId } = await service.store.submitMessage(owner, message);
  const lease = (await service.store.claimRun(runId, "delegation-prepare", 60_000))!;
  const original: GeneralCapability = { available: true, effect: "private_write", tool: { name: "original_write", label: "原写书", description: "原入口",
    parameters: {} as GeneralCapability["tool"]["parameters"], execute: async () => generalTextResult({}) } };
  const child: GeneralCapability = { ...original, tool: { ...original.tool, name: "delegate_task", description: "资料核对" } };
  const prepareDelegation = vi.fn(async (_lease, _input, capabilities: GeneralCapability[], context: string) => {
    expect(capabilities.some(capability => capability.tool.name === "original_write")).toBe(true);
    expect(capabilities.some(capability => capability.tool.name === "web_search")).toBe(true);
    expect(context).toContain("指定引用已解析");
    return [child];
  });
  const wired = new GeneralAgentService(requirePool(), root, { resolve: service.options.resolve, additionalCapabilities: async () => [original],
    resolveReferenceContext: async () => "指定引用已解析", prepareDelegation });
  const prepared = await wired.prepare(lease, message);
  expect(prepareDelegation).toHaveBeenCalledOnce();
  expect(prepared.capabilities).toContain(original);
  expect(prepared.capabilities).toContain(child);
  expect(prepared.systemPrompt).toContain("delegate_task");
  await wired.stop();
});

it("acknowledges external receipts only after revision-fenced reconciliation succeeds", async () => {
  const { owner, sessionId } = await session(); const message = input(sessionId);
  const { runId } = await service.store.submitMessage(owner, message);
  const lease = (await service.store.claimRun(runId, "delegation-ack", 60_000))!;
  const task = { stepKey: "step", callId: "call", kind: "agent_subtask", externalId: "child", resourceId: "child", state: "running" as const, metadata: {} };
  const run = { ...await service.store.readRun(lease), checkpoint: { externalTasks: [task] } };
  const observation = { state: "succeeded" as const, summary: "资料已核对", receipt: generalTextResult({ status: "completed" }) };
  const acknowledge = vi.fn(async () => {});
  const wired = new GeneralAgentService(requirePool(), root, { resolve: service.options.resolve,
    observeExternalTask: async () => observation, afterExternalTaskReconciled: acknowledge });
  vi.spyOn(wired.store, "listExternalRuns").mockResolvedValue([run]);
  const reconcile = vi.spyOn(wired.store, "reconcileExternalTask").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await wired.reconcileExternal(); expect(acknowledge).not.toHaveBeenCalled();
  await wired.reconcileExternal(); expect(acknowledge).toHaveBeenCalledExactlyOnceWith(run, task, observation);
  expect(reconcile).toHaveBeenCalledTimes(2);
  await wired.stop();
});

it("opts public web reads into the bounded read scheduler while keeping questions exclusive", async () => {
  const { owner, sessionId } = await session(); const message = input(sessionId);
  const { runId } = await service.store.submitMessage(owner, message);
  const lease = (await service.store.claimRun(runId, "web-scheduler", 60_000))!;
  const { capabilities } = await service.prepare(lease, message);
  for (const name of ["web_search", "fetch_url"]) {
    expect(capabilities.find(capability => capability.tool.name === name)).toMatchObject({
      available: true, effect: "read", concurrency: "shared",
    });
  }
  const question = capabilities.find(capability => capability.tool.name === "request_user_input");
  expect(question).toMatchObject({ available: true, effect: "private_write" });
  expect(question!.concurrency).not.toBe("shared");
});

it("uses the version saved in the message without writing loading state or snapshots", async () => {
  const { owner, sessionId } = await session();
  const assetId = await skill(owner);
  const message = { ...input(sessionId, [assetId]), selectedSkillVersions: { [assetId]: 1 } };
  const { runId } = await service.store.submitMessage(owner, message);
  const lease = (await service.store.claimRun(runId, "worker", 60_000))!;
  const first = await service.prepare(lease, message);
  expect(first.systemPrompt).toContain('"selectedByUser":true');
  expect((await service.store.readRun(lease)).checkpoint.skillSelections).toBeUndefined();
  expect(first.systemPrompt).not.toContain("红色船灯");
  expect(await instructions(first, assetId, 1)).toContain("红色船灯");
  expect(first.systemPrompt).toContain('"revision":1');
  const { slug } = (await requirePool().query("SELECT slug FROM asset WHERE id=$1", [assetId])).rows[0];
  await upsertCapability({ type: "skill", id: slug, title: "原创拆解技能", creatorUserId: owner, visibility: "private",
    files: [{ path: "SKILL.md", content: "---\nname: rain-bridge\ndescription: 分析故事悬念\n---\n改为检查盐塔中的视角切换。" }] });
  const second = await service.prepare(lease, message);
  expect(second.systemPrompt).not.toContain("红色船灯");
  expect(await instructions(second, assetId, 1)).toContain("红色船灯");
  expect(await instructions(second, assetId, 2)).toContain("红色船灯");
  expect(second.systemPrompt).not.toContain("盐塔中的视角切换");
  expect(second.systemPrompt).toContain('"revision":1');
  const recreated = new GeneralAgentService(requirePool(), root, service.options);
  expect(await instructions(await recreated.prepare(lease, message), assetId, 1)).toContain("红色船灯");
  await recreated.stop();
  await service.store.consumeInputs(lease);
  await service.store.finishRun(lease, { status: "succeeded", summary: "fixture finished" });
  const next = input(sessionId, [assetId]); const submitted = await service.store.submitMessage(owner, next);
  const nextLease = (await service.store.claimRun(submitted.runId, "next-worker", 60000))!;
  const current = await service.prepare(nextLease, next);
  expect(current.systemPrompt).not.toContain("盐塔中的视角切换");
  expect(await instructions(current, assetId, 2)).toContain("盐塔中的视角切换");
  expect(current.systemPrompt).toContain('"revision":2');
  const selectedOld = await service.prepare(nextLease, { ...next, selectedSkillVersions: { [assetId]: 1 } });
  expect(selectedOld.systemPrompt).not.toContain("红色船灯");
  expect(await instructions(selectedOld, assetId, 1)).toContain("红色船灯");
  expect(selectedOld.systemPrompt).toContain('"revision":1');
  expect((await service.skills.load(owner, assetId, 1)).version).toBe(1);
  await service.skills.uninstall(owner, assetId);
  const oldReference = await service.prepare(nextLease, { ...next, selectedSkillVersions: { [assetId]: 1 } });
  expect(oldReference.systemPrompt).not.toContain(`"assetId":"${assetId}"`);
  expect(await instructions(oldReference, assetId, 2)).toContain("红色船灯");
});
it("lists linked methods as metadata and avoids duplicating an explicit selection", async () => {
  const { owner, sessionId } = await session(); const skillId = await skill(owner), personaId = await persona(owner, [skillId]);
  const message = { ...input(sessionId), selectedAgentAssetIds: [personaId] };
  const { runId } = await service.store.submitMessage(owner, message); const lease = (await service.store.claimRun(runId, "persona-skill", 60000))!;
  const prepared = await service.prepare(lease, message);
  expect(prepared.systemPrompt).toContain(`"assetId":"${skillId}"`);
  expect(prepared.systemPrompt).toContain("所选分身保留自己的判断边界");
  expect(prepared.systemPrompt).not.toContain("红色船灯");
  expect(await instructions(prepared, skillId, 1)).toContain("红色船灯");
  const duplicate = await service.prepare(lease, { ...message, selectedSkillAssetIds: [skillId] });
  expect(duplicate.systemPrompt.match(new RegExp(`"assetId":"${skillId}"`, "g"))).toHaveLength(1);
  expect((await service.store.readRun(lease)).checkpoint.skillSelections).toBeUndefined();
});
it("omits unbound linked skills without blocking the selected persona", async () => {
  const { owner, sessionId } = await session(); const skillId = await skill("persona-author"), personaId = await persona("persona-author", [skillId]);
  await requirePool().query("UPDATE asset SET visibility='public',review_status='approved' WHERE id=$1", [personaId]);
  await requirePool().query("INSERT INTO user_asset_subscription(user_id,asset_id,enabled) VALUES($1,$2,true)", [owner, personaId]);
  const message = { ...input(sessionId), selectedAgentAssetIds: [personaId] };
  const { runId } = await service.store.submitMessage(owner, message); const lease = (await service.store.claimRun(runId, "persona-permissions", 60000))!;
  expect((await service.prepare(lease, message)).systemPrompt).not.toContain(`"assetId":"${skillId}"`);
  await requirePool().query("UPDATE asset SET visibility='public',review_status='approved' WHERE id=$1", [skillId]);
  expect((await service.prepare(lease, message)).systemPrompt).not.toContain(`"assetId":"${skillId}"`);
  await requirePool().query("INSERT INTO user_asset_subscription(user_id,asset_id,enabled) VALUES($1,$2,true)", [owner, skillId]);
  expect(await instructions(await service.prepare(lease, message), skillId, 1)).toContain("红色船灯");
  await service.skills.setEnabled(owner, skillId, false);
  expect((await service.prepare(lease, message)).systemPrompt).not.toContain(`"assetId":"${skillId}"`);
  await service.skills.setEnabled(owner, skillId, true);
  await requirePool().query("UPDATE asset SET visibility='private' WHERE id=$1", [skillId]);
  expect((await service.prepare(lease, message)).systemPrompt).not.toContain(`"assetId":"${skillId}"`);
});
it("accepts selected settings with linked skills and preserves personas and settings without bindings", async () => {
  const { owner, sessionId } = await session(); const skillId = await skill(owner), settingId = await persona(owner, [skillId], "setting");
  const message = { ...input(sessionId), selectedAgentAssetIds: [settingId] };
  const { runId } = await service.store.submitMessage(owner, message); const lease = (await service.store.claimRun(runId, "setting-skill", 60000))!;
  expect((await service.prepare(lease, message)).systemPrompt).toContain(`"assetId":"${skillId}"`);
  const noBindings = [await persona(owner), await persona(owner, undefined, "setting")];
  const compatible = await service.prepare(lease, { ...message, selectedAgentAssetIds: noBindings });
  expect(compatible.systemPrompt).not.toContain(`"assetId":"${skillId}"`);
  expect(compatible.systemPrompt).toContain("所选分身保留自己的判断边界");
});

it("omits disabled metadata without revalidating loaded history", async () => {
  const { owner, sessionId } = await session(); const message = input(sessionId);
  const submitted = await service.store.submitMessage(owner, message); const lease = (await service.store.claimRun(submitted.runId, "pinned-worker", 60000))!;
  const saved = await service.skills.save(lease, "make-pinned", { files: [{ path: "SKILL.md", content: "---\nname: pinned-method\ndescription: 分析人物\n---\n读取反派动机。" }] });
  const selected = { ...message, selectedSkillAssetIds: [saved.assetId] };
  const prepared = await service.prepare(lease, selected);
  expect(prepared.systemPrompt).not.toContain("读取反派动机");
  expect(await instructions(prepared, saved.assetId, 1)).toContain("读取反派动机");
  await service.skills.setEnabled(owner, saved.assetId, false);
  expect((await service.prepare(lease, selected)).systemPrompt).not.toContain(`"assetId":"${saved.assetId}"`);
  await service.skills.setEnabled(owner, saved.assetId, true);
  await requirePool().query("UPDATE asset_version SET content=jsonb_set(content,'{packageHash}',to_jsonb($2::text)) WHERE asset_id=$1 AND version=1", [saved.assetId, "0".repeat(64)]);
  const damaged = await service.prepare(lease, selected);
  expect(await instructions(damaged, saved.assetId, 1)).toContain("读取反派动机");
});

it("omits stale inaccessible selections while normal conversation remains available", async () => {
  const { owner, sessionId } = await session();
  const assetId = await skill("another-owner");
  const message = { ...input(sessionId, [assetId]), selectedSkillVersions: { [assetId]: 1 } };
  const { runId } = await service.store.submitMessage(owner, message);
  const lease = (await service.store.claimRun(runId, "worker", 60_000))!;
  expect((await service.prepare(lease, message)).systemPrompt).not.toContain(`"assetId":"${assetId}"`);
  await requirePool().query("INSERT INTO user_asset_subscription(user_id,asset_id,source,enabled) VALUES($1,$2,'user',true)", [owner, assetId]);
  expect((await service.prepare(lease, message)).systemPrompt).not.toContain(`"assetId":"${assetId}"`);
  await requirePool().query("UPDATE asset SET visibility='public',review_status='approved' WHERE id=$1", [assetId]);
  expect(await instructions(await service.prepare(lease, message), assetId, 1)).toContain("红色船灯");
  await requirePool().query("UPDATE user_asset_subscription SET enabled=false WHERE user_id=$1 AND asset_id=$2", [owner, assetId]);
  expect((await service.prepare(lease, message)).systemPrompt).not.toContain(`"assetId":"${assetId}"`);
});

it("preserves loaded history and old owned references after disabling", async () => {
  const { owner, sessionId } = await session(); const message = input(sessionId);
  const { runId } = await service.store.submitMessage(owner, message); const lease = (await service.store.claimRun(runId, "worker", 60000))!;
  const saved = await service.skills.save(lease, "save-method", { files: [{ path: "SKILL.md", content: "---\nname: antagonist-analysis\ndescription: 反派分析\n---\n请读取当前材料中的反派行动。" }] });
  const prepared = await service.prepare(lease, message);
  const list = prepared.capabilities.find(cap => cap.tool.name === "list_skills")!;
  expect((await list.tool.execute("list", {})).details).toMatchObject({ skills: [expect.objectContaining({ assetId: saved.assetId, version: 1 })] });
  const load = prepared.capabilities.find(cap => cap.tool.name === "load_skill")!;
  const receipt = await load.tool.execute("load", { assetId: saved.assetId, version: 1 });
  expect(receipt.details).toMatchObject({ instructions: expect.stringContaining("反派行动") });
  const history: import("@earendil-works/pi-agent-core").AgentMessage[] = [{ role: "toolResult", toolCallId: "load", toolName: "load_skill", ...receipt, isError: false, timestamp: 1 }];
  expect(await prepared.transformContext!(history)).toEqual(history);
  await service.skills.setEnabled(owner, saved.assetId, false);
  expect((await load.tool.execute("after-disable", { assetId: saved.assetId, version: 1 })).details).toMatchObject({ instructions: expect.stringContaining("反派行动") });
  expect((await service.prepare(lease, { ...message, selectedSkillAssetIds: [saved.assetId] })).systemPrompt).not.toContain(`"assetId":"${saved.assetId}"`);
  const recreated = new GeneralAgentService(requirePool(), root, service.options);
  const afterDisable = await recreated.prepare(lease, message);
  const projected = await afterDisable.transformContext!(history);
  expect(projected).toEqual(history);
  expect(JSON.stringify(projected)).toContain("反派行动");
  expect(JSON.stringify(history)).toContain("反派行动");
  await recreated.stop();
});

it("finds stored uploads from the database after service recreation and releases the waiting input", async () => {
  const { owner, sessionId } = await session();
  async function* bytes() { yield Buffer.from("第一章 雨桥\n暗号是北岸九灯。"); }
  const attachment = await service.attachments.upload(owner, sessionId, { clientUploadId: randomUUID(), filename: "小说.txt", stream: bytes() });
  const message = input(sessionId);
  message.parts.push({ type: "resource", ref: { kind: "attachment", id: attachment.id, revision: 1 } });
  expect((await service.store.submitMessage(owner, message)).status).toBe("waiting_resources");
  const recreated = new GeneralAgentService(requirePool(), root, service.options);
  await recreated.parsePending();
  expect((await recreated.attachments.get(owner, sessionId, attachment.id, 1)).status).toBe("ready");
  expect((await recreated.store.readSnapshot(owner, sessionId)).runs[0]?.status).toBe("queued");
  await recreated.stop();
});

async function scanned(owner: string, sessionId: string) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << >> /Contents 4 0 R >>", "<< /Length 0 >>\nstream\n\nendstream"];
  let body = "%PDF-1.4\n"; const offsets: number[] = [];
  for (const [i, object] of objects.entries()) { offsets.push(Buffer.byteLength(body)); body += `${i + 1} 0 obj\n${object}\nendobj\n`; }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 5\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  async function* bytes() { yield Buffer.from(body); }
  return service.attachments.upload(owner, sessionId, { clientUploadId: randomUUID(), filename: "扫描.pdf", stream: bytes() });
}

it("does not let idle scanned uploads occupy all OCR dispatch slots ahead of a requested page", async () => {
  const { owner, sessionId } = await session();
  for (let index = 0; index < 9; index++) {
    const idle = await scanned(owner, sessionId);
    await service.attachments.parse(owner, sessionId, idle.id, 1);
  }
  const requested = await scanned(owner, sessionId);
  await service.attachments.parse(owner, sessionId, requested.id, 1);
  const message = input(sessionId); message.parts.push({ type: "resource", ref: { kind: "attachment", id: requested.id, revision: 1 } });
  await service.store.submitMessage(owner, message);
  const recognizePage = vi.fn(async () => ({ text: "只有这页被请求识别", uncertain: false }));
  const recreated = new GeneralAgentService(requirePool(), root, { ...service.options, recognizePage });
  try {
    await recreated.parsePending();
    expect(recognizePage).toHaveBeenCalledOnce();
    expect((await recreated.attachments.get(owner, sessionId, requested.id, 1)).status).toBe("ready");
    expect((await recreated.attachments.list(owner, sessionId)).filter(attachment => attachment.status === "parsing")).toHaveLength(9);
  } finally { await recreated.stop(); }
});

it("starts OCR only for a waiting request and uses that owner's exact model before releasing the run", async () => {
  const { owner, sessionId } = await session();
  const attachment = await scanned(owner, sessionId);
  const recognizePage = vi.fn(async (model, page) => {
    expect(currentIdentity().userId).toBe(owner);
    expect(model).toEqual({ service: "selected-provider", model: "selected-vision" });
    expect(page).toMatchObject({ pageNumber: 1, mimeType: "image/png" });
    expect(page.bytes.byteLength).toBeGreaterThan(100);
    return { text: "扫描页中的雨桥暗号", uncertain: false };
  });
  const recreated = new GeneralAgentService(requirePool(), root, { ...service.options, recognizePage });
  try {
    await recreated.parsePending();
    expect(recognizePage).not.toHaveBeenCalled();
    expect((await recreated.attachments.get(owner, sessionId, attachment.id, 1)).status).toBe("parsing");
    const message = input(sessionId); message.model = { service: "selected-provider", model: "selected-vision" };
    message.parts.push({ type: "resource", ref: { kind: "attachment", id: attachment.id, revision: 1 } });
    const { runId } = await recreated.store.submitMessage(owner, message);
    await recreated.parsePending();
    expect(recognizePage).toHaveBeenCalledTimes(1);
    expect((await recreated.store.readSnapshot(owner, sessionId)).runs.find(run => run.id === runId)?.status).toBe("queued");
    expect((await recreated.attachments.read(owner, sessionId, { attachmentId: attachment.id, revision: 1 })).text).toContain("雨桥暗号");
  } finally { await recreated.stop(); }
});

it("aborts OCR for a cancelled request and does not commit the provider's late response", async () => {
  const { owner, sessionId } = await session();
  const attachment = await scanned(owner, sessionId);
  const message = input(sessionId);
  message.parts.push({ type: "resource", ref: { kind: "attachment", id: attachment.id, revision: 1 } });
  const { runId } = await service.store.submitMessage(owner, message);
  let signal: AbortSignal | undefined;
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const recognizePage = vi.fn(async (_model, _page, received?: AbortSignal) => {
    signal = received; await pending; return { text: "late result", uncertain: false };
  });
  const recreated = new GeneralAgentService(requirePool(), root, { ...service.options, recognizePage });
  const parsing = recreated.parsePending();
  try {
    await vi.waitFor(() => expect(signal).toBeDefined());
    await recreated.store.requestCancel(owner, runId);
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    finish(); await parsing;
    expect((await recreated.attachments.get(owner, sessionId, attachment.id, 1))).toMatchObject({ status: "parsing", ocrCompletedPages: [] });
    await recreated.parsePending();
    expect(recognizePage).toHaveBeenCalledTimes(1);
    expect((await recreated.store.readSnapshot(owner, sessionId)).runs.find(run => run.id === runId)?.status).toBe("cancelled");
  } finally { finish(); await parsing; await recreated.stop(); }
});

it("does not dispatch another page after the service has stopped", async () => {
  const { owner, sessionId } = await session();
  const attachments = [await scanned(owner, sessionId), await scanned(owner, sessionId)];
  const message = input(sessionId);
  for (const attachment of attachments) message.parts.push({ type: "resource", ref: { kind: "attachment", id: attachment.id, revision: 1 } });
  const { runId } = await service.store.submitMessage(owner, message);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const recognizePage = vi.fn(async () => { await pending; return { text: "late result", uncertain: false }; });
  const recreated = new GeneralAgentService(requirePool(), root, { ...service.options, recognizePage });
  const parsing = recreated.parsePending();
  try {
    await vi.waitFor(() => expect(recognizePage).toHaveBeenCalledTimes(1));
    await recreated.stop(); finish(); await parsing;
    await recreated.parsePending();
    expect(recognizePage).toHaveBeenCalledTimes(1);
  } finally { finish(); await parsing; await recreated.stop(); await service.store.requestCancel(owner, runId); }
});

it("activates the full advisor from the real versioned picker reference and isolates relationship retention", async () => {
  const { owner, sessionId } = await session();
  await syncUserFromSub2api({ id: owner }); await upsertUserAvatar({ userId: owner, name: "我的智能体", persona: "本人设定" });
  const pack = await readGoutoujunshiPackage();
  const methodId = await upsertCapability({ type: "skill", id: "strategist-romance", title: "狗头军师", catalogGroup: "strategist", files: pack.files });
  const saved = await saveTemplateResource({ schemaVersion: 1, type: "agent", sourceId: randomUUID(), name: "狗头军师", summary: "完整关系咨询，分析资料并按反馈调整方案。",
    applicability: "用户讨论暧昧关系、沟通、冲突、修复或退出。", content: "## 动机\n帮助用户维护情绪、安全、自尊与互惠。\n\n## 性格与行为边界\n先核对说话人和目标，再读取对应资料，区分事实和假设，给出首选与备选的理由及代价，随用户反馈调整。资料不足时保持未知，不替用户发送，也不在未同意时保存关系档案。沟通建议保留观察窗口和停止条件，用户补充新信息后重新核对原判断与行动方案；不保证对方回应或关系成功。",
    tags: [], source: {}, profile: { purpose: "advisor", skillAssetIds: [methodId!] } }, { ownerId: owner, creatorName: "夹具", official: false,
      graph: { executeRead: async (_query, params) => [{ revisionId: params!.revisionId, namespace: params!.namespace,
        revision: params!.revision, bundleJson: params!.bundleJson }] as any, executeWrite: async () => {} } });
  if (!saved.ok) throw new Error(saved.message);
  expect(saved.ok).toBe(true);
  const message = { ...input(sessionId), capabilityRefs: [{ kind: "template-resource", id: `template-resource:${saved.resource.assetId}:${saved.resource.version}` }] };
  const submitted = await service.store.submitMessage(owner, message); const lease = (await service.store.claimRun(submitted.runId, "advisor-fixture", 60000))!;
  const wired = new GeneralAgentService(requirePool(), root, { resolve: service.options.resolve, resolveReferenceContext: async () => "已读取用户所选画像",
    resolvePersona: async () => ({ name: "主神·阿伟", systemPrompt: "默认角色" }) });
  const prepared = await wired.prepare(lease, message);
  expect(prepared.systemPrompt.startsWith("你是狗头军师")).toBe(true);
  expect(prepared.systemPrompt).toContain(`"assetId":"${methodId}"`);
  const names = prepared.capabilities.map(capability => capability.tool.name);
  expect(names).toEqual(expect.arrayContaining(["relationship_memory_status", "read_relationship_memory", "update_relationship_memory", "control_relationship_memory", "analyze_relationship_trend"]));
  expect(names).not.toContain("retain_user_memory"); expect(names).not.toContain("search_user_memory");
  const loaded = await prepared.capabilities.find(capability => capability.tool.name === "load_skill")!.tool.execute("read-original", { assetId: methodId!, version: 1 });
  expect(loaded.details).toMatchObject({ name: "goutoujunshi", hostInstructions: expect.stringContaining("control_relationship_memory"),
    instructions: expect.stringContaining("先接住情绪，再分清事实") });
  expect((loaded.details as any).resources.filter((resource: any) => resource.path.startsWith("references/"))).toHaveLength(44);
  const resource = await prepared.capabilities.find(capability => capability.tool.name === "read_skill_resource")!.tool.execute("read-guide", { assetId: methodId!, version: 1, path: "references/knowledge/07-沟通冲突与修复.md" });
  expect((resource.details as any).content.length).toBeGreaterThan(100);
  await syncUserFromSub2api({ id: owner });
  const avatar = await upsertUserAvatar({ userId: owner, name: "本人化身", persona: "本人设定" });
  await service.skills.setAgentSkillAssetIds(owner, avatar.uid, [methodId!]);
  const implicit = await wired.prepare(lease, { ...message, capabilityRefs: [] });
  expect(implicit.capabilities.some(capability => capability.tool.name === "relationship_memory_status")).toBe(true);
  expect(implicit.capabilities.some(capability => capability.tool.name === "retain_user_memory")).toBe(true);
  const call = await service.store.prepareTool(lease, { stepKey: "activate-relationship", tool: "load_skill", input: { assetId: methodId!, version: 1 }, sideEffect: false });
  await service.store.startTool(lease, call.id);
  await service.store.finishTool(lease, call.id, { status: "succeeded", receipt: loaded });
  const blocked = await implicit.capabilities.find(capability => capability.tool.name === "retain_user_memory")!.tool.execute("do-not-save", {});
  expect(blocked.details).toMatchObject({ status: "unavailable" });
  const old = { role: "toolResult", toolCallId: "old-memory", toolName: "read_relationship_memory", timestamp: Date.now(), isError: false,
    content: [{ type: "text", text: "已删除的旧关系资料" }], details: { memoryView: "obsolete" } } as any;
  const current = await implicit.transformContext!([old]);
  expect(current[0]).toMatchObject({ isError: true, details: { status: "unavailable" } });
  expect(JSON.stringify(current)).not.toContain("已删除的旧关系资料");
  await wired.stop();
});

it("prepares a bound book through its original tools/context policy without another history or execution", async () => {
  const own = await session(); const message = { ...input(own.sessionId), selectedSkillAssetIds: ["99999999999999999"], binding: { kind: "book" as const, id: "existing-book" } };
  const { runId } = await service.store.submitMessage(own.owner, message);
  const lease = (await service.store.claimRun(runId, "bound-book-policy", 60_000))!;
  const options = { projectRoot: root, language: "zh", model: { provider: "fixture", modelId: "fixture" }, pipeline: {} as never };
  const original: GeneralCapability["tool"] = { name: "original_book_tool", label: "原书工具", description: "沿用原流程", parameters: { type: "object", properties: {} } as never,
    execute: async () => generalTextResult({ ok: true }) };
  const config = vi.fn(async (_lease, bound, resolved) => {
    expect(bound.binding).toEqual(message.binding); expect(resolved).toBe(options);
    return { ...resolved, model: { id: "fixture", name: "Fixture", provider: "fixture", api: "openai-completions", baseUrl: "http://unused.invalid", reasoning: false, input: ["text"], contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }, sessionKind: "chat", bookId: null,
      sessionId: lease.sessionId, extraTools: [original], capabilityContext: "原母本与共创上下文" } as import("@skoob/core").AgentSessionConfig;
  });
  const wired = new GeneralAgentService(requirePool(), root, { resolve: async () => options,
    bookSessionConfig: config,
  });
  const context = { resolved: options, domainState: new Map<string, unknown>() };
  const first = await wired.prepare(lease, message, context); const next = await wired.prepare(lease, message, context);
  expect(config).toHaveBeenCalledTimes(2);
  expect(first.capabilities.find(capability => capability.tool.name === original.name)?.tool).toBe(original);
  expect(first.capabilities.find(capability => capability.tool.name === "propose_action")).toMatchObject({ effect: "read" });
  expect(first.domain).toBeDefined(); expect((next.domain as import("@skoob/core").BookAgentTurnProfile)?.state).toBe((first.domain as import("@skoob/core").BookAgentTurnProfile)?.state);
  const projected = await first.domain?.transformContext?.([{ role: "user", content: "原任务", timestamp: 1 }]);
  expect(JSON.stringify(projected)).toContain("原母本与共创上下文");
  await wired.stop();
});
