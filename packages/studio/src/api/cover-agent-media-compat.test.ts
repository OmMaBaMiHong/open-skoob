import { Hono } from "hono";
import sharp from "sharp";
import { beforeEach, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  canEdit: vi.fn(), identity: vi.fn(), saveOriginal: vi.fn(), putCover: vi.fn(), deleteCover: vi.fn(),
  readCoverKey: vi.fn(), coverUrl: vi.fn(), readCoverObject: vi.fn(), query: vi.fn(), getAsset: vi.fn(), getAgent: vi.fn(),
  readBook: vi.fn(), storageEnabled: vi.fn(), generator: vi.fn(),
}));
vi.mock("./resource-access.js", () => ({ canEditResource: mock.canEdit, assetAccessGate: vi.fn(), agentAccessGate: vi.fn(), graphAccessGate: vi.fn() }));
vi.mock("./auth-context.js", () => ({ identityOf: mock.identity }));
vi.mock("@skoob/core/db", () => ({
  putCover: mock.putCover, deleteCover: mock.deleteCover, readCoverKey: mock.readCoverKey,
  coverUrl: mock.coverUrl, coverFilePath: vi.fn(() => "/cover-file"), readCoverObject: mock.readCoverObject,
  CoverRejected: class CoverRejected extends Error { constructor(readonly reason: string, message: string) { super(message); } }, MAX_COVER_BYTES: 5 * 1024 * 1024,
  COVER_ASPECT: { width: 3, height: 4 }, getAsset: mock.getAsset, getAgent: mock.getAgent,
  readBook: mock.readBook, query: mock.query, isSourceStoreEnabled: mock.storageEnabled,
}));
vi.mock("@skoob/core", () => ({ saveAgentMediaOriginal: mock.saveOriginal }));
import { registerCoverRoutes } from "./cover-routes.js";

function app() {
  const hono = new Hono();
  registerCoverRoutes(hono, { generate: mock.generator });
  return hono;
}

beforeEach(() => {
  vi.clearAllMocks();
  mock.canEdit.mockResolvedValue(true);
  mock.identity.mockResolvedValue({ userId: "alice", user: null });
  mock.saveOriginal.mockResolvedValue({ objectKey: "agents/7/media/12", media: { id: 12 } });
  mock.putCover.mockResolvedValue({ key: "cover-key" });
  mock.deleteCover.mockResolvedValue(undefined);
  mock.coverUrl.mockImplementation(async (key: string) => `signed:${key}`);
  mock.storageEnabled.mockReturnValue(true);
  mock.generator.mockResolvedValue({ buffer: Buffer.from([5, 6, 7]), contentType: "image/png" });
  mock.readBook.mockResolvedValue(null);
  mock.getAgent.mockResolvedValue({ name: "林微", persona: "侦探", bio: "冷静" });
});

it("saves the original Agent cover upload and keeps the old endpoint selecting it as primary", async () => {
  const bytes = new Uint8Array(await sharp({ create: { width: 3, height: 2, channels: 3, background: "#d14" } }).png().toBuffer());
  const form = new FormData();
  form.set("file", new File([bytes], "front.png", { type: "image/png" }));
  form.set("view", "front"); form.set("purpose", "portrait");
  const response = await app().request("/api/v1/covers/agent/agent-a", { method: "PUT", body: form });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true, key: "agents/7/media/12", mediaId: 12 });
  expect(mock.saveOriginal).toHaveBeenCalledWith(expect.objectContaining({
    agentUid: "agent-a", body: bytes, contentType: "image/png", mediaType: "image", source: "upload",
    view: "front", purpose: "portrait", fileName: "front.png", createdByUserId: "alice", selectAsPrimary: true,
  }));
  expect(mock.putCover).not.toHaveBeenCalled();
});

it("uses decoded bytes to reject a PDF mislabeled as an Agent image", async () => {
  const pdf = new TextEncoder().encode("%PDF-1.7 fake document");
  const form = new FormData();
  form.set("file", new File([pdf], "portrait.png", { type: "image/png" }));
  const response = await app().request("/api/v1/covers/agent/agent-a", { method: "PUT", body: form });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: "COVER_TYPE" });
  expect(mock.saveOriginal).not.toHaveBeenCalled();
});

it("accepts an actual PNG despite a stale MIME label and stores the exact original bytes", async () => {
  const bytes = new Uint8Array(await sharp({ create: { width: 2, height: 2, channels: 3, background: "#2ad" } }).png().toBuffer());
  const form = new FormData();
  form.set("file", new File([bytes], "front.bin", { type: "text/plain" }));
  const response = await app().request("/api/v1/covers/agent/agent-a", { method: "PUT", body: form });
  expect(response.status).toBe(200);
  expect(mock.saveOriginal).toHaveBeenCalledWith(expect.objectContaining({ body: bytes, contentType: "image/png" }));
});

it("registers original generated Agent image bytes using the already injected generator", async () => {
  const response = await app().request("/api/v1/covers/agent/agent-a/generate", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "侧面人物", view: "side" }),
  });
  expect(response.status).toBe(200);
  expect(mock.generator).toHaveBeenCalledWith({ prompt: "侧面人物", size: "1024x1024" });
  expect(mock.saveOriginal).toHaveBeenCalledWith(expect.objectContaining({
    body: new Uint8Array([5, 6, 7]), contentType: "image/png", source: "generated",
    view: "side", mediaType: "image", createdByUserId: "alice", selectAsPrimary: true,
  }));
  expect(mock.putCover).not.toHaveBeenCalled();
});

it("does not invoke image generation when original storage is unavailable", async () => {
  mock.storageEnabled.mockReturnValue(false);
  const response = await app().request("/api/v1/covers/agent/agent-a/generate", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "正面人物" }),
  });
  expect(response.status).toBe(503);
  expect(mock.generator).not.toHaveBeenCalled();
});
