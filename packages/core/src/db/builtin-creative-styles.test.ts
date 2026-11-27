import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  enabled: false,
  records: new Map<string, { assetId: string; version: number; title: string }>(),
  find: vi.fn(),
  save: vi.fn(),
}));
vi.mock("./pool.js", () => ({ getPool: () => store.enabled ? {} : null }));
vi.mock("./creative-style-store.js", () => ({ findCreativeStyleBySlug: store.find, saveCreativeStyle: store.save }));

import { syncBuiltinCreativeStyles } from "./builtin-creative-styles.js";

describe("shipped built-in creative style initialization", () => {
  beforeEach(() => {
    store.enabled = false;
    store.records.clear();
    store.find.mockReset().mockImplementation(async (slug: string) => store.records.get(slug) ?? null);
    store.save.mockReset().mockImplementation(async (input: { slug: string; style: { title: string } }) => {
      const record = { assetId: String(120001 + store.records.size), version: 1, title: input.style.title };
      store.records.set(input.slug, record);
      return record;
    });
  });

  it("follows the existing disabled database capability without reading or writing the store", async () => {
    expect(await syncBuiltinCreativeStyles()).toEqual({ enabled: false, created: 0, reused: 0 });
    expect(store.find).not.toHaveBeenCalled();
    expect(store.save).not.toHaveBeenCalled();
  });

  it("loads all shipped definitions and reuses the same IDs and versions on subsequent bootstraps", async () => {
    store.enabled = true;
    const first = await syncBuiltinCreativeStyles();
    const second = await syncBuiltinCreativeStyles();
    expect(first).toMatchObject({ enabled: true, created: 186, reused: 0, referenceCount: 184, authoredTextCount: 2 });
    expect(second).toMatchObject({ enabled: true, created: 0, reused: 186 });
    if (!first.enabled || !second.enabled) throw new Error("Expected the enabled initialization result");
    expect(second.styles.map(({ assetId, version }) => ({ assetId, version }))).toEqual(first.styles.map(({ assetId, version }) => ({ assetId, version })));
    expect(store.save).toHaveBeenCalledTimes(186);
    expect(store.save.mock.calls.every(([input]) => input.ownerId === null && input.source === "builtin" && input.visibility === "public" && input.reviewStatus === "approved")).toBe(true);
    expect(second).toMatchObject({ generatedMedia: 0, createdProjects: 0, externalWrites: 0 });
  });

  it("leaves store failures observable to the existing bootstrap error handler", async () => {
    store.enabled = true;
    store.find.mockRejectedValueOnce(new Error("existing store failure"));
    await expect(syncBuiltinCreativeStyles()).rejects.toThrow("existing store failure");
    expect(store.save).not.toHaveBeenCalled();
  });
});
