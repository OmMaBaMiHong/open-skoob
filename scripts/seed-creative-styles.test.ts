import { describe, expect, it, vi } from "vitest";
import { CreativeStyleDefinitionSchema } from "../packages/core/src/creative-styles/creative-styles.js";
import {
  AUTHORED_TEXT_STYLE_ENTRIES,
  loadCreativeStyleSeedEntries, seedCreativeStyles, type CreativeStyleSeedPorts,
} from "./seed-creative-styles.mjs";

describe("built-in creative style seed", () => {
  it("validates the authored text style definitions", async () => {
    const entries = await loadCreativeStyleSeedEntries();
    expect(entries).toHaveLength(AUTHORED_TEXT_STYLE_ENTRIES.length);
    expect(entries.map(entry => entry.slug)).toEqual(AUTHORED_TEXT_STYLE_ENTRIES.map(entry => entry.slug));
    entries.forEach(entry => expect(CreativeStyleDefinitionSchema.safeParse(entry.style).success).toBe(true));
    expect(AUTHORED_TEXT_STYLE_ENTRIES.map(entry => entry.style.creationDomains)).toEqual([["general"], ["novel"]]);
    for (const entry of AUTHORED_TEXT_STYLE_ENTRIES) {
      expect(entry.style.outputModalities).toEqual(["text"]);
      expect(entry.style.presentation.samples).toEqual([]);
      expect(entry.style.consumption.text?.guidance).toBeTruthy();
      expect(entry.style.consumption.image).toBeUndefined();
    }
  });

  it("reuses existing built-in IDs/versions on rerun and writes only style assets", async () => {
    const records = new Map<string, { assetId: string; version: number; title: string }>();
    const find = vi.fn<CreativeStyleSeedPorts["find"]>(async slug => records.get(slug) ?? null);
    const save = vi.fn<CreativeStyleSeedPorts["save"]>(async input => {
      expect(input.ownerId).toBeNull(); expect(input.source).toBe("builtin");
      expect(input.visibility).toBe("public"); expect(input.reviewStatus).toBe("approved");
      const record = { assetId: String(120001 + records.size), version: 1, title: input.style.title };
      records.set(input.slug, record); return record;
    });
    const first = await seedCreativeStyles({ find, save });
    expect(first.created).toBe(2); expect(first.reused).toBe(0);
    expect(first.referenceCount).toBe(0); expect(first.authoredTextCount).toBe(2);
    const second = await seedCreativeStyles({ find, save });
    expect(second.created).toBe(0); expect(second.reused).toBe(2);
    expect(second.styles.map(({ assetId, version }) => ({ assetId, version }))).toEqual(first.styles.map(({ assetId, version }) => ({ assetId, version })));
    expect(save).toHaveBeenCalledTimes(2);
    expect(second).toMatchObject({ generatedMedia: 0, createdProjects: 0, externalWrites: 0 });
  });
});