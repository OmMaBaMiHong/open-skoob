import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryStrict: vi.fn(), registerAsset: vi.fn(), putAssetContent: vi.fn(),
  deleteCapability: vi.fn(), invalidateAssetCache: vi.fn(), getCachedAssets: vi.fn(),
  getCachedContent: vi.fn(), readPromptLibrary: vi.fn(),
}));
vi.mock("@skoob/core/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@skoob/core/db")>(),
  queryStrict: mocks.queryStrict, registerAsset: mocks.registerAsset,
  putAssetContent: mocks.putAssetContent, deleteCapability: mocks.deleteCapability,
  invalidateAssetCache: mocks.invalidateAssetCache,
  getCachedAssets: mocks.getCachedAssets, getCachedContent: mocks.getCachedContent,
}));
vi.mock("@skoob/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@skoob/core")>(), readPromptLibrary: mocks.readPromptLibrary,
}));
vi.mock("./auth-context.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./auth-context.js")>(), isAdminRequest: async () => true,
}));
import { createEngineRoutes } from "./engine-routes.js";

const body = (kind = "chapter-writing") => ({
  kind, name: "普通提示词", content: "保留普通模板正文", enabled: true,
});
function app() { return createEngineRoutes({ projectRoot: "/tmp/skoob-engine-resource-boundary" }); }
function put(kind?: string) {
  return app().request("/api/v1/prompt-templates/example", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body(kind)),
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.queryStrict.mockResolvedValue([]);
  mocks.registerAsset.mockResolvedValue({ id: "123" });
  mocks.readPromptLibrary.mockResolvedValue(null);
  mocks.getCachedAssets.mockResolvedValue([]);
  mocks.getCachedContent.mockResolvedValue("保留普通模板正文");
});

describe("legacy prompt template resource format boundary", () => {
  it.each(["creative_style", "production_media_preset"])("keeps %s out of the legacy list and editor", async (subtype) => {
    mocks.getCachedAssets.mockResolvedValue([
      { id: "40", slug: "example", subtype, title: "固定版本资源", tags: [] },
      { id: "41", slug: "ordinary", subtype: "chapter-writing", title: "普通模板", tags: [] },
    ]);
    const listing = await app().request("/api/v1/prompt-templates");
    expect((await listing.json()).templates.map((entry: { id: string }) => entry.id)).toEqual(["ordinary"]);
    expect((await put(subtype)).status).toBe(400);
    expect(mocks.registerAsset).not.toHaveBeenCalled();
    expect(mocks.putAssetContent).not.toHaveBeenCalled();
  });

  it.each(["creative_style", "production_media_preset"])("cannot overwrite or delete existing %s by supplying a legacy kind", async (subtype) => {
    mocks.queryStrict.mockResolvedValue([{ id: "40", subtype }]);
    const edited = await put();
    expect(edited.status).toBe(400);
    expect((await edited.json()).error.message).toContain("固定版本定义");
    expect((await app().request("/api/v1/prompt-templates/example", { method: "DELETE" })).status).toBe(400);
    expect(mocks.registerAsset).not.toHaveBeenCalled();
    expect(mocks.putAssetContent).not.toHaveBeenCalled();
    expect(mocks.deleteCapability).not.toHaveBeenCalled();
  });

  it("retains ordinary template create, edit, and delete behavior", async () => {
    expect((await put()).status).toBe(200);
    expect(mocks.registerAsset).toHaveBeenCalledWith(expect.objectContaining({ slug: "example", subtype: "chapter-writing" }));
    expect(mocks.putAssetContent).toHaveBeenCalledWith("123", "template.md", "保留普通模板正文");
    mocks.queryStrict.mockResolvedValue([{ id: "123", subtype: "chapter-writing" }]);
    expect((await put()).status).toBe(200);
    expect((await app().request("/api/v1/prompt-templates/example", { method: "DELETE" })).status).toBe(200);
    expect(mocks.deleteCapability).toHaveBeenCalledWith("123");
  });
});
