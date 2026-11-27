import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  readGate: vi.fn(), canEdit: vi.fn(), identity: vi.fn(), query: vi.fn(), owner: vi.fn(), voice: vi.fn(), saveField: vi.fn(), indexVoice: vi.fn(),
  create: vi.fn(), primary: vi.fn(), updateMeta: vi.fn(), remove: vi.fn(), listMedia: vi.fn(), readProdMedia: vi.fn(), registerOriginal: vi.fn(),
  library: vi.fn(), saveOriginal: vi.fn(), recoverOriginal:vi.fn(),generator: vi.fn(), sourceEnabled: vi.fn(),job:vi.fn(),jobView:vi.fn(),jobs:vi.fn(),readJob:vi.fn(),observe:vi.fn(),cancel:vi.fn(),
}));
vi.mock("./resource-access.js", () => ({ agentAccessGate: mock.readGate, canEditResource: mock.canEdit }));
vi.mock("./auth-context.js", () => ({ identityOf: mock.identity }));
vi.mock("@skoob/core/db", () => ({
  queryStrict: mock.query, readAgentMediaOwner: mock.owner, createAgentMedia: mock.create,
  setAgentMediaPrimary: mock.primary, updateAgentMediaMetadata: mock.updateMeta, deleteAgentMedia: mock.remove,
  listAgentMedia: mock.listMedia, readProductionMedia: mock.readProdMedia, registerAgentMediaOriginal: mock.registerOriginal,
  readProductionVoiceTemplate: mock.voice, setAgentProfileExtraKey: mock.saveField, isSourceStoreEnabled: mock.sourceEnabled,
  indexAgentVoiceRecording: mock.indexVoice,
}));
vi.mock("@skoob/core",async () => ({
  ProductionVoiceTemplateRefSchema: (await import("../../../core/src/production/voice-templates.js")).ProductionVoiceTemplateRefSchema,
  AgentImageCreateSchema:(await import("../../../core/src/agent-media/image-contracts.js")).AgentImageCreateSchema,
  AgentMediaIndexError:class AgentMediaIndexError extends Error {},
  readAgentMediaLibrary:mock.library,saveAgentMediaOriginal:mock.saveOriginal,recoverAgentMediaOriginal:mock.recoverOriginal,
}));
vi.mock("./agent-media-jobs.js",()=>({createAgentImageJob:mock.job,agentImageJobView:mock.jobView,listAgentImageJobs:mock.jobs,
  readAgentImageTask:mock.readJob,observeAgentImageInBackground:mock.observe,cancelAgentImageJob:mock.cancel}));
vi.mock("./production-image-provider.js",()=>({productionImageProvider:{connection:()=>{}},ProductionImageProviderError:class ProductionImageProviderError extends Error{}}));

import { registerAgentMediaRoutes } from "./agent-media-routes.js";

const library = { agentUid: "agent-a", name: "林微", primaryMediaId: null, media: [
  { id: 12, agentUid: "agent-a", mediaType: "image", url: "https://signed.example/12", voiceRef: null,
    view: "front", purpose: "reference", source: "upload", fileName: "portrait.png", contentType: "image/png",
    byteSize: 4, isPrimary: false, isOriginal: true },
] };

function app() { const h = new Hono(); registerAgentMediaRoutes(h); return h; }

beforeEach(() => {
  vi.clearAllMocks();
  mock.readGate.mockResolvedValue(null);
  mock.canEdit.mockResolvedValue(true);
  mock.identity.mockResolvedValue({ userId: "alice", user: null });
  mock.query.mockResolvedValue([]);
  mock.owner.mockResolvedValue({ id: 7, uid: "agent-a", name: "林微", ownerUserId: "alice", origin: "user:alice", coverKey: "legacy" });
  mock.create.mockResolvedValue({ id: 12, agentId: 7, mediaType: "image", objectKey: "agents/7/media/new", voiceRef: null });
  mock.saveOriginal.mockResolvedValue({ objectKey: "agents/7/media/new", media: { id: 12, agentId: 7, mediaType: "image", objectKey: "agents/7/media/new" } });
  mock.primary.mockResolvedValue({ owner: { id: 7 }, media: { id: 12 } });
  mock.library.mockResolvedValue(library);
  mock.generator.mockResolvedValue({ buffer: Buffer.from([1, 2, 3]), contentType: "image/png" });
  mock.sourceEnabled.mockReturnValue(true);
  mock.indexVoice.mockResolvedValue(undefined);
  mock.recoverOriginal.mockResolvedValue({id:12});
  mock.job.mockResolvedValue({id:"21",status:"queued"});
  mock.jobView.mockImplementation(async value=>({...value,agentUid:"agent-a",model:"image-cloud"}));
  mock.jobs.mockResolvedValue([{id:"21",status:"queued"}]);
  mock.readJob.mockResolvedValue({id:"21",status:"queued"});
  mock.cancel.mockResolvedValue({id:"21",status:"queued",cancelRequestedAt:"now",cancelReceipt:{state:"unsupported"}});
});

it("returns one UID-based library with a time-bound media URL through the shared projection", async () => {
  const response = await app().request("/api/v1/agents/agent-a/media");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(library);
  expect(mock.readGate).toHaveBeenCalledWith(expect.anything(), "agent-a");
  expect(mock.library).toHaveBeenCalledWith("agent-a", "alice");
});

it("saves the verified voice version on the original Agent profile", async () => {
  const ref = { assetId: "82", version: 2 };
  const voice = { ...ref, title: "原角色音色" };
  mock.voice.mockResolvedValue(voice);
  const response = await app().request("/api/v1/agents/agent-a/media/default-voice", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(ref),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ defaultVoice: voice });
  expect(mock.voice).toHaveBeenCalledWith("82", 2, "alice");
  expect(mock.saveField).toHaveBeenCalledWith("agent-a", "productionDefaultVoice", ref);
});
it("blocks a cross-owner upload even when an asset slug or graph alias appears to belong to that user", async () => {
  mock.canEdit.mockResolvedValue(false);
  mock.identity.mockResolvedValue({ userId: "bob", user: null });
  mock.query.mockResolvedValue([{ id: "asset-alias-collision" }]);
  const form = new FormData(); form.set("file", new File([new Uint8Array([1, 2, 3])], "portrait.png", { type: "image/png" }));
  const response = await app().request("/api/v1/agents/agent-a/media", { method: "POST", body: form });
  expect(response.status).toBe(403);
  expect(mock.query).not.toHaveBeenCalled();
  expect(mock.saveOriginal).not.toHaveBeenCalled();
  expect(mock.create).not.toHaveBeenCalled();
});

it("stores upload bytes unchanged and does not select the new file as Agent cover", async () => {
  const bytes = new Uint8Array([9, 8, 7, 6]);
  const form = new FormData(); form.set("file", new File([bytes], "front.png", { type: "image/png" }));
  form.set("view", "front"); form.set("purpose", "reference");
  const response = await app().request("/api/v1/agents/agent-a/media", { method: "POST", body: form });
  expect(response.status).toBe(201);
  expect(mock.saveOriginal).toHaveBeenCalledWith(expect.objectContaining({ agentUid: "agent-a", body: bytes, contentType: "image/png", mediaType: "image", source: "upload", view: "front", purpose: "reference", fileName: "front.png", createdByUserId: "alice" }));
  expect(mock.primary).not.toHaveBeenCalled();
});

it("adds an uploaded role recording to the reusable voice directory by the existing media ID", async () => {
  const objectKey = "agents/7/media/voice";
  mock.saveOriginal.mockResolvedValueOnce({ objectKey, media: { id: 24, mediaType: "audio", objectKey } });
  const body = new FormData();
  body.set("file", new File([new Uint8Array([1, 2])], "voice.wav", { type: "audio/wav" }));
  const response = await app().request("/api/v1/agents/agent-a/media", { method: "POST", body });
  expect(response.status).toBe(201);
  expect(mock.saveOriginal).toHaveBeenCalledTimes(1);
  expect(mock.indexVoice).toHaveBeenCalledExactlyOnceWith({ ownerId: "alice", agentUid: "agent-a", mediaId: 24, name: "林微" });
});

it("requires an explicit prompt before invoking the existing generator", async () => {
  const response = await app().request("/api/v1/agents/agent-a/media/generate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
  expect(response.status).toBe(400);
  expect(mock.job).not.toHaveBeenCalled();
});

it("does not incur generation when the source object store is unavailable", async () => {
  mock.sourceEnabled.mockReturnValue(false);
  const response = await app().request("/api/v1/agents/agent-a/media/generate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "正面人物形象" }) });
  expect(response.status).toBe(503);
  expect(mock.job).not.toHaveBeenCalled();
});

it("returns the durable gallery job immediately and does not promise saved media or change the primary",async()=>{
  const response=await app().request("/api/v1/agents/agent-a/media/generate",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({prompt:"侧面人物形象",size:"1024x1024",view:"side",clientRequestId:"attempt-one"})});
  expect(response.status).toBe(202);
  expect(await response.json()).toMatchObject({job:{id:"21",status:"queued",agentUid:"agent-a"},prompt:"侧面人物形象"});
  expect(mock.job).toHaveBeenCalledWith("alice","agent-a",expect.objectContaining({prompt:"侧面人物形象",view:"side",clientRequestId:"attempt-one",location:"cloud"}),expect.anything());
  expect(mock.saveOriginal).not.toHaveBeenCalled();expect(mock.primary).not.toHaveBeenCalled();
});
it("reads only the current owner Agent task and resumes observation without submitting a new request",async()=>{
  const response=await app().request("/api/v1/agents/agent-a/media/image-jobs/21");
  expect(response.status).toBe(200);expect(mock.readJob).toHaveBeenCalledWith("alice","agent-a","21");
  expect(mock.observe).toHaveBeenCalledWith("alice","agent-a","21",expect.anything());expect(mock.job).not.toHaveBeenCalled();
  mock.readJob.mockResolvedValue({id:"21",status:"completed"});mock.observe.mockClear();
  await app().request("/api/v1/agents/agent-a/media/image-jobs/21");expect(mock.observe).not.toHaveBeenCalled();
});
it("retains same-Agent job pagination and reports an unsupported cancellation honestly",async()=>{
  expect((await app().request("/api/v1/agents/agent-a/media/image-jobs?limit=1")).status).toBe(200);
  expect(mock.jobs).toHaveBeenCalledWith("alice","agent-a",{limit:2});
  const response=await app().request("/api/v1/agents/agent-a/media/image-jobs/21/cancel",{method:"POST"});
  expect(response.status).toBe(202);expect(await response.json()).toMatchObject({job:{status:"queued",cancelReceipt:{state:"unsupported"}}});
});
it("does not expose private generation tasks to a read-only visitor",async()=>{
  mock.canEdit.mockResolvedValue(false);
  expect((await app().request("/api/v1/agents/agent-a/media/image-jobs")).status).toBe(403);
  expect(mock.jobs).not.toHaveBeenCalled();
});
it("recovers an already uploaded original under the same Agent without invoking generation",async()=>{
  const response=await app().request("/api/v1/agents/agent-a/media/recover",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({recoveryId:"original-receipt"})});
  expect(response.status).toBe(200);expect(mock.recoverOriginal).toHaveBeenCalledWith("agent-a","original-receipt");expect(mock.job).not.toHaveBeenCalled();
});

it("edits, deletes, and adopts media from owned production library under the same Agent",async()=>{
  mock.updateMeta.mockResolvedValue({ id: 12, agentId: 7, mediaType: "image", view: "侧面", purpose: "新定妆" });
  const patched = await app().request("/api/v1/agents/agent-a/media/12", {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ view: "侧面", purpose: "新定妆" }),
  });
  expect(patched.status).toBe(200);
  expect(mock.updateMeta).toHaveBeenCalledWith("agent-a", 12, { view: "侧面", purpose: "新定妆" });

  mock.remove.mockResolvedValue({ deleted: { id: 12 }, nextCoverKey: "" });
  const removed = await app().request("/api/v1/agents/agent-a/media/12", { method: "DELETE" });
  expect(removed.status).toBe(200);
  expect(mock.remove).toHaveBeenCalledWith("agent-a", 12);

  mock.readProdMedia.mockResolvedValue({ id: 99, objectKey: "productions/p1/media/99.png", mediaType: "image", contentType: "image/png", fileName: "ref.png", byteSize: 128, view: "全身", purpose: "场景参考" });
  mock.listMedia.mockResolvedValue([{ id: 12, objectKey: "legacy", view: "正面", purpose: "旧定妆" }]);
  mock.registerOriginal.mockResolvedValue({ id: 45, agentId: 7, mediaType: "image", objectKey: "productions/p1/media/99.png" });
  const adopted = await app().request("/api/v1/agents/agent-a/media/from-library", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sourceKind: "production_media", projectId: "p1", mediaId: 99, replaceMediaId: 12 }),
  });
  expect(adopted.status).toBe(201);
  expect(mock.registerOriginal).toHaveBeenCalledWith(expect.objectContaining({
    agentUid: "agent-a", objectKey: "productions/p1/media/99.png", source: "library-adopt",
  }));
  expect(mock.primary).toHaveBeenCalledWith("agent-a", 45);
  expect(mock.remove).toHaveBeenCalledWith("agent-a", 12);
});
