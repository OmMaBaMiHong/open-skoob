import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ identity: vi.fn(), admin: vi.fn(), list: vi.fn(), read: vi.fn(), save: vi.fn(), visibility: vi.fn(), review: vi.fn(), versions: vi.fn(), cover: vi.fn(), trash: vi.fn() }));
vi.mock("./auth-context.js", () => ({ currentIdentity: mocks.identity, isAdminRequest: mocks.admin }));
vi.mock("@skoob/core/db", () => ({ ProductionVoiceTemplateError: class extends Error {}, listProductionVoiceTemplates: mocks.list,
  readProductionVoiceTemplate: mocks.read, saveProductionVoiceTemplate: mocks.save, setProductionVoiceTemplateVisibility: mocks.visibility,
  reviewProductionVoiceTemplate: mocks.review, listProductionVoiceTemplateVersions: mocks.versions, coverUrl: mocks.cover,
  setProductionVoiceTemplateDeleted: mocks.trash }));
import { registerProductionVoiceTemplateRoutes } from "./production-voice-template-routes.js";
const template = { assetId: "42", version: 1, title: "洛仙", summary: "", tags: [], language: "zh", creationDomains: [], applicationScenes: [], references: [], providers: [],
  ownerId: "owner", creatorName: "Author", visibility: "private", reviewStatus: "pending", isOwner: true,
  recordings: [{ source: { kind: "agent_media", agentUid: "actor", mediaId: 1 }, objectKey: "agents/1/recording.wav", mediaType: "audio", contentType: "audio/wav", fileName: "recording.wav", byteSize: 42, durationSeconds: 3, sourceLabel: "upload" }] };
function app() { const app = new Hono(); registerProductionVoiceTemplateRoutes(app); return app; }
const json = (body: unknown, method = "POST") => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
beforeEach(() => { vi.resetAllMocks(); mocks.identity.mockReturnValue({ userId: "owner", loggedIn: true, user: { displayName: "Author" } }); mocks.admin.mockResolvedValue(false);
  mocks.cover.mockResolvedValue("https://storage.test/read-time"); mocks.list.mockResolvedValue({ items: [template], nextCursor: null }); mocks.read.mockResolvedValue(template);
  mocks.save.mockResolvedValue(template); mocks.visibility.mockResolvedValue(template); mocks.review.mockResolvedValue(template); mocks.versions.mockResolvedValue([{ version: 1 }]); });
describe("voice template API", () => {
  it("routes delete and restore using the signed-in identity and keeps trash private", async () => {
    expect((await app().request("/api/v1/production-voice-templates/42", { method: "DELETE" })).status).toBe(200);
    expect(mocks.trash).toHaveBeenLastCalledWith("42", "owner", true);
    expect((await app().request("/api/v1/production-voice-templates/42/restore", { method: "POST" })).status).toBe(200);
    expect(mocks.trash).toHaveBeenLastCalledWith("42", "owner", false);
    mocks.identity.mockReturnValue({ loggedIn: false, userId: null });
    expect((await app().request("/api/v1/production-voice-templates?scope=trash")).status).toBe(401);
    expect((await app().request("/api/v1/production-voice-templates/42", { method: "DELETE" })).status).toBe(401);
    expect(mocks.trash).toHaveBeenCalledTimes(2);
  });
  it("signs frozen original keys at read time and never exposes the key or invents provider data", async () => {
    const response = await app().request("/api/v1/production-voice-templates?scope=mine&language=zh&limit=2");
    expect(response.status).toBe(200); const body = await response.json();
    expect(body.items[0].recordings[0].url).toBe("https://storage.test/read-time");
    expect(body.items[0].recordings[0]).not.toHaveProperty("objectKey"); expect(body.items[0].providers).toEqual([]);
    expect(mocks.list).toHaveBeenCalledWith(expect.objectContaining({ scope: "mine", language: "zh", limit: 2, userId: "owner" }));
  });
  it("requires the existing owner for writes and allows incomplete private drafts", async () => {
    const response = await app().request("/api/v1/production-voice-templates", json({ template: { title: "待补录音" } }));
    expect(response.status).toBe(201); expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ ownerId: "owner", template: expect.objectContaining({ references: [], providers: [] }) }));
    expect((await app().request("/api/v1/production-voice-templates", json({ template: { title: "x" }, ownerId: "stranger" }))).status).toBe(400);
    mocks.identity.mockReturnValue({ loggedIn: false, userId: null });
    expect((await app().request("/api/v1/production-voice-templates?scope=mine")).status).toBe(401);
    expect((await app().request("/api/v1/production-voice-templates", json({ template: { title: "x" } }))).status).toBe(401);
    expect((await app().request("/api/v1/production-voice-templates/42?version=1")).status).toBe(200);
    expect(mocks.read).toHaveBeenLastCalledWith("42", 1, null);
  });
  it("uses fixed versions/CAS and reuses admin review without an extra approval flow", async () => {
    expect((await app().request("/api/v1/production-voice-templates/42", json({ template: { title: "x" } }, "PUT"))).status).toBe(400);
    expect((await app().request("/api/v1/production-voice-templates/42", json({ baseVersion: 1, template: { title: "x" } }, "PUT"))).status).toBe(200);
    expect(mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ assetId: "42", baseVersion: 1, ownerId: "owner" }));
    expect((await app().request("/api/v1/production-voice-templates/42/review", json({ version: 1, reviewStatus: "approved" }))).status).toBe(403);
    expect(mocks.review).not.toHaveBeenCalled(); mocks.admin.mockResolvedValue(true);
    expect((await app().request("/api/v1/production-voice-templates/42/review", json({ version: 1, reviewStatus: "approved" }))).status).toBe(200);
    expect((await app().request("/api/v1/production-voice-templates/42?version=0")).status).toBe(400);
    expect((await app().request("/api/v1/production-voice-templates/nope")).status).toBe(400);
  });
});
