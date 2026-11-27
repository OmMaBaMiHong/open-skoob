import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import sharp from "sharp";
import { beforeAll, afterAll, expect, it, vi } from "vitest";
import { GeneralAttachmentService } from "../agent/general/attachments.js";
import { GeneralArtifactService } from "../agent/general/artifacts.js";
import { GeneralAgentStore, type GeneralRunLease } from "../db/general-agent-store.js";
import { createGeneralImageTools, type GeneralImageProvider } from "../agent/general/image-tools.js";
import { inspectGeneralImage, prepareGeneralImage } from "../agent/general/image-codec.js";
import type { GeneralCapability } from "../agent/general/tools.js";

let pool: Pool; let root: string; let store: GeneralAgentStore; let attachments: GeneralAttachmentService; let artifacts: GeneralArtifactService;
beforeAll(async () => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  pool = new Pool({ connectionString: process.env.SKOOB_DATABASE_URL });
  root = await mkdtemp(join(tmpdir(), "general-images-")); store = new GeneralAgentStore(pool);
  attachments = new GeneralAttachmentService(pool, root); artifacts = new GeneralArtifactService(pool, root);
});
afterAll(async () => { await pool?.end(); if (root) await rm(root, { recursive: true, force: true }); });
async function image(color = "red", format: "png" | "jpeg" | "webp" = "png", width = 64) {
  return sharp({ create: { width, height: 48, channels: 3, background: color } }).toFormat(format).toBuffer();
}
async function fixture() {
  const owner = randomUUID(); const { sessionId } = await store.createSession(owner, randomUUID());
  const { runId } = await store.submitMessage(owner, { sessionId, messageId: randomUUID(), parts: [{ type: "text", text: "生成图片" }],
    model: { service: "fixture", model: "vision" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
  const lease = (await store.claimRun(runId, "images-worker", 60_000))!;
  return { owner, sessionId, lease };
}
async function call(lease: GeneralRunLease, capability: GeneralCapability, callId: string, args: unknown) {
  await capability.preflight?.(args);
  const prepared = await store.prepareTool(lease, { stepKey: callId, tool: capability.tool.name, input: args, sideEffect: capability.effect !== "read" });
  await store.startTool(lease, prepared.id);
  const result = await capability.tool.execute(callId, args);
  await store.finishTool(lease, prepared.id, { status: "succeeded", receipt: result, artifacts: await capability.artifacts?.(callId) });
  return result;
}

it.each(["png", "jpeg", "webp"] as const)("decodes actual %s pixels and bounds the transmitted copy", async format => {
  const original = await image("green", format, 4096);
  expect(await inspectGeneralImage(original)).toMatchObject({ mimeType: `image/${format}`, width: 4096, height: 48 });
  const prepared = await prepareGeneralImage(original);
  expect(prepared.transformation).toMatchObject({ originalWidth: 4096, width: 2048, height: 24 });
  expect((await sharp(prepared.bytes).stats()).channels[1]!.mean).toBeGreaterThan(100);
});

it("rejects a valid-looking image header with corrupt pixels", async () => {
  const bytes = await image();
  await expect(inspectGeneralImage(bytes.subarray(0, 40))).rejects.toMatchObject({ code: "INVALID_IMAGE" });
  await expect(prepareGeneralImage(Buffer.from("not an image"))).rejects.toMatchObject({ code: "INVALID_IMAGE" });
});

it("passes actual owned image bytes to vision and hides the tool for a text-only model", async () => {
  const f = await fixture(); const original = await image();
  const uploaded = await attachments.upload(f.owner, f.sessionId, { clientUploadId: randomUUID(), filename: "scene.png", stream: (async function* () { yield original; })() });
  await attachments.parse(f.owner, f.sessionId, uploaded.id, 1);
  const options = { lease: f.lease, attachments, artifacts, visionAvailable: true };
  const view = createGeneralImageTools(options)[0]!;
  const output = await view.tool.execute("view", { source: { kind: "attachment", id: uploaded.id, revision: 1 } });
  const pixels = output.content.find(part => part.type === "image")!;
  if (pixels.type !== "image") throw new Error("Missing pixels");
  const decoded = await sharp(Buffer.from(pixels.data, "base64")).stats();
  expect(decoded.channels[0]!.mean).toBeGreaterThan(200);
  expect(createGeneralImageTools({ ...options, visionAvailable: false })[0]!.available).toBe(false);
  const stranger = createGeneralImageTools({ ...options, lease: { ...f.lease, ownerId: "stranger" } })[0]!;
  await expect(stranger.tool.execute("view", { source: { kind: "attachment", id: uploaded.id, revision: 1 } })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("generates, persists and edits the same image artifact after recreating the services", async () => {
  const f = await fixture(); const red = await image("red"); const blue = await image("blue");
  const generate = vi.fn<GeneralImageProvider["generate"]>(async task => ({ bytes: task.kind === "generate" ? red : blue }));
  const provider: GeneralImageProvider = { model: { service: "fixture-images", model: "chosen-image" }, generate };
  const capabilities = createGeneralImageTools({ lease: f.lease, attachments, artifacts, visionAvailable: true, provider });
  const result = await call(f.lease, capabilities[1]!, "first-image", { prompt: "红色船灯", title: "船灯" });
  const first = (result.details as { artifacts: { id: string; revision: number }[] }).artifacts[0]!;
  const ref = { id: first.id, revision: first.revision };
  const recovered = new GeneralArtifactService(pool, root);
  expect((await recovered.read(f.owner, f.sessionId, ref.id, ref.revision)).bytes).toEqual(red);
  const next = createGeneralImageTools({ lease: f.lease, attachments: new GeneralAttachmentService(pool, root), artifacts: recovered, visionAvailable: true, provider });
  const edited = await call(f.lease, next[2]!, "second-image", { prompt: "改成蓝色", title: "蓝色船灯", references: [{ kind: "artifact", ...ref }] });
  const sent = generate.mock.calls[1]![0];
  expect(sent.kind).toBe("edit"); expect(sent.references).toHaveLength(1);
  expect((await sharp(sent.references[0]!.bytes).stats()).channels[0]!.mean).toBeGreaterThan(200);
  const editedRef = (edited.details as { artifacts: { id: string; revision: number }[] }).artifacts[0]!;
  expect(editedRef.id).not.toBe(ref.id);
  const content = await recovered.read(f.owner, f.sessionId, editedRef.id, 1);
  expect(content.bytes).toEqual(blue);
  expect(content.artifact.sourceRefs).toEqual([{ kind: "artifact", ...ref }]);
  const snapshot = await store.readSnapshot(f.owner, f.sessionId);
  expect(snapshot.artifacts).toHaveLength(2);
  expect(snapshot.events.filter(event => event.type === "artifact")).toHaveLength(2);
  expect(JSON.stringify(snapshot.events)).not.toContain("storageRef");
  await expect(recovered.read("stranger", f.sessionId, ref.id, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(recovered.read(f.owner, "other-session", ref.id, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("commits artifact metadata and the tool receipt together, and rolls both back on invalid source references", async () => {
  const f = await fixture();
  const prepared = await store.prepareTool(f.lease, { stepKey: "failed-publication", tool: "generate_image", input: {}, sideEffect: true });
  await store.startTool(f.lease, prepared.id);
  const artifact = await artifacts.stage(f.lease, "failed-publication", { kind: "image", title: "image", filename: "image.png", mimeType: "image/png", bytes: await image(),
    sourceRefs: [{ kind: "attachment", id: "missing", revision: 1 }] });
  await expect(store.finishTool(f.lease, prepared.id, { status: "succeeded", receipt: {}, artifacts: [artifact] })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await store.readSnapshot(f.owner, f.sessionId)).artifacts).toHaveLength(0);
  expect((await pool.query("SELECT status FROM agent_tool_call WHERE slug=$1", [prepared.id])).rows[0]?.status).toBe("executing");
  await store.requestCancel(f.owner, f.lease.id);
  await expect(store.finishTool(f.lease, prepared.id, { status: "succeeded", receipt: {}, artifacts: [{ ...artifact, sourceRefs: [] }] })).rejects.toMatchObject({ code: "RUN_CANCELLED" });
  expect((await store.readSnapshot(f.owner, f.sessionId)).artifacts).toHaveLength(0);
});
