import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { GeneralAttachmentService, GeneralArtifactService, type AgentMessageInput } from "@skoob/core";
import { GeneralSessionSnapshotSchema } from "@skoob/core/general-agent";
import { GeneralAgentStore, SkillLoader, requirePool, upsertCapability } from "@skoob/core/db";
import { createGeneralAgentRoutes } from "./routes.js";

let store: GeneralAgentStore;
let attachments: GeneralAttachmentService;
let artifacts: GeneralArtifactService;
let app: ReturnType<typeof createGeneralAgentRoutes>;
let root: string;
const notify = vi.fn();
beforeAll(async () => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  root = await mkdtemp(join(tmpdir(), "skoob-general-routes-"));
  store = new GeneralAgentStore(requirePool());
  attachments = new GeneralAttachmentService(requirePool(), root);
  artifacts = new GeneralArtifactService(requirePool(), root);
  app = createGeneralAgentRoutes({ store, attachments, artifacts, skills: new SkillLoader(requirePool()), notify, identify: async c => ({ userId: c.req.header("X-Test-Owner") ?? null }) });
});
afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });
const base = "/api/v1/general-agent";
it("returns owner-scoped advisor methods and enabled ordinary Skills without collapsing identical slugs", async () => {
  const owner = randomUUID(), another = randomUUID(), slug = `same-${randomUUID()}`;
  const own = await upsertCapability({ type: "skill", id: slug, title: "反派分析", creatorUserId: owner, visibility: "private" });
  const other = await upsertCapability({ type: "skill", id: slug, title: "反派分析", creatorUserId: another, visibility: "private" });
  await requirePool().query("UPDATE asset SET catalog_group='strategist' WHERE id=$1", [own]);
  await requirePool().query("INSERT INTO user_asset_subscription(user_id,asset_id,enabled) VALUES($1,$2,true),($3,$4,true)", [owner, own, another, other]);
  const listedMethods = async () => {
    const response = await app.request(`${base}/skills`, { headers: headers(owner) });
    expect(response.status).toBe(200);
    const { skills } = await response.json();
    return skills.filter((skill: { id: string }) => skill.id === slug);
  };
  await requirePool().query("INSERT INTO user_asset_subscription(user_id,asset_id,enabled) VALUES($1,$2,true)", [owner, other]);
  expect(await listedMethods()).toEqual([expect.objectContaining({ assetId: own, id: slug, catalogGroup: "strategist", version: 1 })]);
  await requirePool().query("UPDATE asset SET visibility='public',review_status='approved' WHERE id=$1", [other]);
  expect(await listedMethods()).toEqual(expect.arrayContaining([expect.objectContaining({ assetId: own, id: slug }), expect.objectContaining({ assetId: other, id: slug })]));
  await requirePool().query("UPDATE user_asset_subscription SET enabled=false WHERE user_id=$1 AND asset_id=$2", [owner, own]);
  // Advisors remain discoverable after legacy subscription disables (SkillLoader contract).
  expect(await listedMethods()).toEqual(expect.arrayContaining([expect.objectContaining({ assetId: own, id: slug }),expect.objectContaining({ assetId: other, id: slug })]));
  await requirePool().query("UPDATE user_asset_subscription SET enabled=false WHERE user_id=$1 AND asset_id=$2", [owner, other]);
  expect(await listedMethods()).toEqual([expect.objectContaining({ assetId: own, id: slug })]);
  expect((await app.request(`${base}/skills`)).status).toBe(401);
});
function headers(owner: string) { return { "X-Test-Owner": owner, "Content-Type": "application/json" }; }
function input(sessionId: string): AgentMessageInput {
  return { messageId: randomUUID(), sessionId, parts: [{ type: "text", text: "拆书" }], model: { service: "fixture", model: "fixture:free" },
    selectedSkillAssetIds: ["skill-17"], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" };
}
async function session() { const owner = randomUUID(); return { owner, sessionId: (await store.createSession(owner, randomUUID())).sessionId }; }

it("lists owned history and rejects invalid pagination without exposing other accounts", async () => {
  const own = await session(), other = await session();
  await store.submitMessage(own.owner, input(own.sessionId));
  await store.submitMessage(other.owner, input(other.sessionId));
  const response = await app.request(`${base}/sessions`, { headers: headers(own.owner) });
  expect(response.status).toBe(200);
  expect((await response.json()).sessions.map((row: { id: string }) => row.id)).toEqual([own.sessionId]);
  expect((await app.request(`${base}/sessions`)).status).toBe(401);
  expect((await app.request(`${base}/sessions?limit=1000`, { headers: headers(own.owner) })).status).toBe(400);
  expect((await app.request(`${base}/sessions?cursor=broken`, { headers: headers(own.owner) })).status).toBe(400);
});

it("rejects anonymous access and denies another owner's snapshot, events and cancel", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, input(sessionId));
  expect((await app.request(`${base}/sessions/${sessionId}`)).status).toBe(401);
  expect((await app.request(`${base}/sessions/${sessionId}`, { headers: headers("stranger") })).status).toBe(404);
  expect((await app.request(`${base}/sessions/${sessionId}/events`, { headers: headers("stranger") })).status).toBe(404);
  expect((await app.request(`${base}/runs/${runId}/cancel`, { method: "POST", headers: headers("stranger") })).status).toBe(404);
});

it("creates and submits idempotently while preserving explicit model and selected Skill IDs", async () => {
  const owner = randomUUID(), request = { clientRequestId: randomUUID() };
  const create = () => app.request(`${base}/sessions`, { method: "POST", headers: headers(owner), body: JSON.stringify(request) });
  const one = await (await create()).json();
  expect(await (await create()).json()).toEqual(one);
  const message = input(one.sessionId);
  const submit = () => app.request(`${base}/sessions/${one.sessionId}/messages`, { method: "POST", headers: headers(owner), body: JSON.stringify(message) });
  const first = await submit(), second = await submit();
  expect(first.status).toBe(202);
  expect(await first.json()).toEqual(await second.json());
  const snapshot = GeneralSessionSnapshotSchema.parse(await (await app.request(`${base}/sessions/${one.sessionId}`, { headers: headers(owner) })).json());
  expect(snapshot.messages).toHaveLength(1);
  expect(snapshot.messages[0].model).toEqual(message.model);
  expect(snapshot.messages[0].selectedSkillAssetIds).toEqual(["skill-17"]);
  expect(notify).toHaveBeenCalled();
});

it("rejects simulation without verified identity before queueing a background run", async () => {
  const { owner, sessionId } = await session();
  const response = await app.request(`${base}/sessions/${sessionId}/messages`, {
    method: "POST", headers: headers(owner), body: JSON.stringify({ ...input(sessionId), creationStrategy: "simulate" }),
  });
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ error: { code: "LOGIN_REQUIRED" } });
  expect((await store.readSnapshot(owner, sessionId)).runs).toHaveLength(0);
});

it("uploads raw bytes, parses the same persistent attachment and downloads the exact original", async () => {
  const { owner, sessionId } = await session();
  const novel = "第一章 灯塔\n陆青在蓝色水壶里发现了北岸地图。";
  const upload = await app.request(`${base}/sessions/${sessionId}/attachments`, { method: "POST",
    headers: { "X-Test-Owner": owner, "X-Upload-Id": randomUUID(), "X-File-Name": encodeURIComponent("../同名小说.txt"), "Content-Type": "application/octet-stream" }, body: Buffer.from(novel) });
  expect(upload.status).toBe(202);
  const { attachment } = await upload.json();
  expect(attachment.status).toBe("stored");
  const parse = await app.request(`${base}/sessions/${sessionId}/attachments/${attachment.id}/retry`, { method: "POST", headers: headers(owner), body: JSON.stringify({ revision: 1 }) });
  expect(parse.status).toBe(200);
  expect((await parse.json()).attachment.id).toBe(attachment.id);
  const original = await app.request(`${base}/sessions/${sessionId}/attachments/${attachment.id}/original?revision=1`, { headers: headers(owner) });
  expect(await original.text()).toBe(novel);
  expect(original.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect((await app.request(`${base}/sessions/${sessionId}/attachments/${attachment.id}/original?revision=1`, { headers: headers("stranger") })).status).toBe(404);
  const snapshot = GeneralSessionSnapshotSchema.parse(await (await app.request(`${base}/sessions/${sessionId}`, { headers: headers(owner) })).json());
  expect(snapshot.attachments).toEqual([expect.objectContaining({ id: attachment.id, status: "ready", charCount: Array.from(novel).length })]);
  const list = await app.request(`${base}/sessions/${sessionId}/attachments`, { headers: headers(owner) });
  expect((await list.json()).attachments).toEqual(snapshot.attachments);
  expect((await app.request(`${base}/sessions/${sessionId}/attachments`, { headers: headers("stranger") })).status).toBe(404);
});

it("projects public state without internal checkpoints, thinking, leases or storage paths", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, input(sessionId));
  const lease = (await store.claimRun(runId, "private-worker-label", 60_000))!;
  await store.saveRunCheckpoint(lease, { privateMarker: "never-send-this-checkpoint", messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "private-reasoning-fixture" }] }] });
  const response = await app.request(`${base}/sessions/${sessionId}`, { headers: headers(owner) });
  const text = await response.text();
  expect(text).not.toContain("private-reasoning-fixture");
  expect(text).not.toContain("never-send-this-checkpoint");
  expect(text).not.toContain("private-worker-label");
  expect(text).not.toContain("storageRef");
  expect(GeneralSessionSnapshotSchema.parse(JSON.parse(text)).runs[0]?.status).toBe("running");
});

it("replays events strictly after the saved cursor and rejects malformed cursors before streaming", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, input(sessionId));
  await store.claimRun(runId, "worker", 60_000);
  const response = await app.request(`${base}/sessions/${sessionId}/events?after=2`, { headers: headers(owner) });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const chunk = await reader.read();
  const text = new TextDecoder().decode(chunk.value);
  expect(text).toContain('"seq":3');
  expect(text).not.toContain('"seq":2');
  await reader.cancel();
  expect((await app.request(`${base}/sessions/${sessionId}/events?after=bad`, { headers: headers(owner) })).status).toBe(400);
});

it("does not accept an answer after cancellation and reports cancelling truthfully", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, input(sessionId));
  const lease = (await store.claimRun(runId, "worker", 60_000))!;
  const question = await store.recordQuestion(lease, { callId: "question", question: "分析哪一份？" });
  const stopped = await app.request(`${base}/runs/${runId}/cancel`, { method: "POST", headers: headers(owner) });
  expect(await stopped.json()).toEqual({ status: "cancelling" });
  const answer = await app.request(`${base}/runs/${runId}/answer`, { method: "POST", headers: headers(owner), body: JSON.stringify({ ...question, input: input(sessionId) }) });
  expect(answer.status).toBe(409);
  expect((await answer.json()).error.code).toBe("QUESTION_CLOSED");
});

it("serves the committed artifact bytes by owner, session and version, with HTML forced to download", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, input(sessionId));
  const lease = (await store.claimRun(runId, "artifact-worker", 60_000))!;
  const call = await store.prepareTool(lease, { stepKey: "artifact", tool: "write_file", input: {}, sideEffect: true });
  await store.startTool(lease, call.id);
  const bytes = Buffer.from("<html><script>parent.example()</script></html>");
  const artifact = await artifacts.stage(lease, "artifact", { kind: "file", title: "示例页面", filename: "example.html", mimeType: "text/html", bytes, sourceRefs: [] });
  const url = `${base}/sessions/${sessionId}/artifacts/${artifact.id}/content?revision=1`;
  expect((await app.request(url, { headers: headers(owner) })).status).toBe(404);
  await store.finishTool(lease, call.id, { status: "succeeded", receipt: {}, artifacts: [artifact] });
  const response = await app.request(url, { headers: headers(owner) });
  expect(response.status).toBe(200); expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  expect(response.headers.get("Content-Disposition")).toContain("attachment;");
  expect(response.headers.get("Content-Security-Policy")).toContain("sandbox");
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect((await app.request(url, { headers: headers("stranger") })).status).toBe(404);
  expect((await app.request(url.replace(sessionId, "other-session"), { headers: headers(owner) })).status).toBe(404);
  expect((await app.request(url.replace("revision=1", "revision=2"), { headers: headers(owner) })).status).toBe(404);
});
