import { beforeEach, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ owner: vi.fn(), list: vi.fn(), ensureLegacy: vi.fn(), sign: vi.fn(), voice: vi.fn() }));
vi.mock("../db/agent-media-store.js", () => ({ readAgentMediaOwner: mock.owner, listAgentMedia: mock.list, ensureLegacyAgentCoverMedia: mock.ensureLegacy }));
vi.mock("../db/production-voice-templates.js", () => ({ readProductionVoiceTemplate: mock.voice }));
vi.mock("../db/cover-store.js", () => ({ coverUrl: mock.sign }));
import { readAgentMediaLibrary } from "../agent-media/read.js";

beforeEach(() => {
  vi.clearAllMocks();
  mock.owner.mockResolvedValue({ id: 7, uid: "agent-a", name: "林微", ownerUserId: "alice", origin: "user:alice", coverKey: "old-thumbnail" });
  mock.list.mockResolvedValue([]);
  mock.ensureLegacy.mockResolvedValue(null);
  mock.sign.mockImplementation(async (key: string) => `signed:${key}`);
});

it("exposes an unindexed current legacy cover without claiming source-quality bytes", async () => {
  const library = await readAgentMediaLibrary("agent-a");
  expect(library?.primaryMediaId).toBeNull();
  expect(mock.ensureLegacy).toHaveBeenCalledWith("agent-a", "old-thumbnail");
  expect(library?.media[0]).toMatchObject({
    id: null, source: "legacy-cover", url: "signed:old-thumbnail", isPrimary: true, isOriginal: false,
  });
});

it("keeps a registered legacy cover as gallery media without describing it as an original", async () => {
  mock.list.mockResolvedValue([{
    id: 10, agentId: 7, mediaType: "image", objectKey: "old-thumbnail", voiceRef: null,
    view: "", purpose: "legacy-primary", source: "legacy-cover", fileName: "", contentType: "",
    byteSize: null, createdByUserId: null, createdAt: "2026-10-24T00:00:00Z",
  }]);
  const library = await readAgentMediaLibrary("agent-a");
  expect(library?.primaryMediaId).toBe(10);
  expect(mock.ensureLegacy).toHaveBeenCalledWith("agent-a", "old-thumbnail");
  expect(library?.media[0]).toMatchObject({ id: 10, source: "legacy-cover", isPrimary: true, isOriginal: false });
});

it("returns a stable numeric ref when first-read legacy indexing succeeds", async () => {
  const legacy = {
    id: 13, agentId: 7, mediaType: "image", objectKey: "old-thumbnail", voiceRef: null,
    view: "", purpose: "legacy-primary", source: "legacy-cover", fileName: "", contentType: "",
    byteSize: null, createdByUserId: null, createdAt: "2026-10-24T00:00:00Z",
  };
  mock.ensureLegacy.mockImplementation(async () => { mock.list.mockResolvedValue([legacy]); return legacy; });
  const library = await readAgentMediaLibrary("agent-a");
  expect(library?.primaryMediaId).toBe(13);
  expect(library?.media[0]).toMatchObject({ id: 13, source: "legacy-cover", isOriginal: false });
  expect(mock.ensureLegacy.mock.invocationCallOrder[0]).toBeLessThan(mock.list.mock.invocationCallOrder[0]!);
});

it("projects the role default only when the viewer can read its fixed voice version", async () => {
  const ref = { assetId: "82", version: 2 };
  const voice = { ...ref, title: "角色音色" };
  mock.owner.mockResolvedValue({ name: "林微", coverKey: "", defaultVoice: ref });
  mock.voice.mockImplementation(async (_id, _version, viewer) => viewer === "alice" ? voice : null);
  expect((await readAgentMediaLibrary("agent-a", "alice"))?.defaultVoice).toEqual(voice);
  expect(mock.voice).toHaveBeenCalledWith("82", 2, "alice");
  expect((await readAgentMediaLibrary("agent-a", "bob"))?.defaultVoice).toBeUndefined();
});
