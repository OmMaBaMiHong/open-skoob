import { beforeEach, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  query: vi.fn(), clearPrimary: vi.fn(), saveOriginal: vi.fn(), s3Send: vi.fn(), enabled: vi.fn(),
}));
vi.mock("../db/pool.js", () => ({ queryStrict: mock.query }));
vi.mock("../db/source-store.js", () => ({
  getS3: () => ({ send: mock.s3Send }), bucketName: () => "test", isSourceStoreEnabled: mock.enabled,
}));
vi.mock("../db/agent-media-store.js", () => ({ clearAgentMediaPrimary: mock.clearPrimary }));
vi.mock("../agent-media/write.js", () => ({ saveAgentMediaOriginal: mock.saveOriginal }));
import { deleteCover, MAX_COVER_BYTES, putCover } from "../db/cover-store.js";

beforeEach(() => {
  vi.clearAllMocks();
  mock.query.mockImplementation(async (sql: string) => sql.startsWith("SELECT cover_key") ? [{ cover_key: "agents/7/media/legacy" }] : []);
  mock.clearPrimary.mockResolvedValue(undefined);
  mock.saveOriginal.mockResolvedValue({ objectKey: "agents/7/media/new", media: { id: 11 } });
  mock.s3Send.mockResolvedValue({});
  mock.enabled.mockReturnValue(true);
});

it("routes Agent cover writes through original-media registration without the legacy thumbnail size cap", async () => {
  const bytes = new Uint8Array(MAX_COVER_BYTES + 1);
  await expect(putCover({ owner: { kind: "agent", id: "agent-a" }, body: bytes, contentType: "image/png" }))
    .resolves.toEqual({ key: "agents/7/media/new" });
  expect(mock.saveOriginal).toHaveBeenCalledWith(expect.objectContaining({
    agentUid: "agent-a", body: bytes, contentType: "image/png", source: "upload", mediaType: "image", selectAsPrimary: true,
  }));
  expect(mock.s3Send).not.toHaveBeenCalled();
});

it("clears an Agent primary through the atomic media-store operation without deleting gallery bytes", async () => {
  await deleteCover({ kind: "agent", id: "agent-a" });
  expect(mock.clearPrimary).toHaveBeenCalledWith("agent-a");
  expect(mock.query).not.toHaveBeenCalled();
  expect(mock.s3Send).not.toHaveBeenCalled();
});
