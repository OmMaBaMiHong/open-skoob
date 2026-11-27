import { describe, expect, it } from "vitest";
import { EMPTY_SUMMON } from "../types/composer";
import { addTemplateResourceCapability, hasTemplateResourceCapability, removeCapability, restoreTemplateResourceCapabilities, templateResourceCapability } from "./template-resource-capabilities";
import { hasLatestTemplateCandidate, initialTemplateResourceVersion, parseTemplateResourceText, templateResourceHistoryVersions } from "./template-resources";
import { templateResourceRefsForNavigation } from "./agent-navigation";

describe("template resource upload parsing", () => {
  it("keeps Markdown intact and maps its filename while leaving missing fields visible", async () => {
    const raw = "# Rules\n\nNever break the story's point of view.";
    const result = await parseTemplateResourceText({ text: raw, fileName: "mentor.md", fallbackType: "agent" });
    expect(result.raw).toBe(raw);
    expect(result.bundle.content).toBe(raw);
    expect(result.bundle.name).toBe("mentor");
    expect(result.bundle.type).toBe("agent");
    expect(result.issues.join(" ")).toContain("适用范围");
  });

  it("preserves malformed JSON as editable draft content and keeps the unmodified raw input", async () => {
    const raw = "{ broken json";
    const result = await parseTemplateResourceText({ text: raw, fileName: "broken.json", fallbackType: "genre" });
    expect(result.raw).toBe(raw);
    expect(result.bundle.content).toBe(raw);
    expect(result.bundle.name).toBe("broken");
    expect(result.issues[0]).toContain("JSON 解析失败");
  });

  it("normalizes a v1 bundle without dropping source and applicability fields", async () => {
    const raw = JSON.stringify({
      schemaVersion: 1, type: "setting", sourceId: "city-setting", name: "雾城", summary: "雨夜城市。",
      tags: ["悬疑", 3], content: "规则正文", applicability: "都市悬疑",
      source: { author: "作者", license: "CC-BY", ignored: "field" },
      futureMetadata: { preserve: "in original text" },
    });
    const result = await parseTemplateResourceText({ text: raw, fileName: "city.json", fallbackType: "agent" });
    expect(result.raw).toBe(raw);
    expect(result.bundle).toMatchObject({
      type: "setting", sourceId: "city-setting", name: "雾城", tags: ["悬疑"],
      applicability: "都市悬疑", source: { author: "作者", license: "CC-BY" },
    });
    expect(result.bundle).not.toHaveProperty("futureMetadata");
    expect(result.issues).toEqual([]);
  });

  it("uses a stable content digest as sourceId for repeated raw files", async () => {
    const raw = "# Same source\n\nIdentical upload";
    const first = await parseTemplateResourceText({ text: raw, fileName: "one.md", fallbackType: "genre" });
    const second = await parseTemplateResourceText({ text: raw, fileName: "renamed.md", fallbackType: "genre" });
    const changed = await parseTemplateResourceText({ text: raw + "!", fileName: "one.md", fallbackType: "genre" });
    expect(first.bundle.sourceId).toBe(second.bundle.sourceId);
    expect(first.bundle.sourceId).not.toBe(changed.bundle.sourceId);
  });
});

describe("pinned template resource capabilities", () => {
  it("pins the exact asset version, removes that reference, and omits it from navigation after removal", () => {
    const ref = templateResourceCapability("asset:42", 7);
    const pinned = addTemplateResourceCapability(EMPTY_SUMMON, ref, "雾城世界设定");
    expect(pinned.caps).toEqual([{ ref: { kind: "template-resource", id: "template-resource:asset%3A42:7" }, label: "雾城世界设定" }]);
    expect(hasTemplateResourceCapability(pinned)).toBe(true);

    const removed = removeCapability(pinned, ref);
    expect(removed.caps).toEqual([]);
    expect(hasTemplateResourceCapability(removed)).toBe(false);
    expect(templateResourceRefsForNavigation(undefined, removed.caps.map(cap => cap.ref))).toEqual([]);
  });

  it("uses explicit destination refs when restoring a creation and de-duplicates them", () => {
    const ref = templateResourceCapability("asset-1", 2);
    expect(templateResourceRefsForNavigation([ref.id, ref.id], [])).toEqual([ref]);
    expect(templateResourceRefsForNavigation(undefined, [ref, { kind: "genre", id: "x" }])).toEqual([ref]);
  });

  it("restores a pinned template resource without legacy catalogs and keeps its asset version", () => {
    const id = "template-resource:asset%3A42:7";
    expect(restoreTemplateResourceCapabilities([
      { kind: "template-resource", id, label: "雾城世界设定" },
    ], EMPTY_SUMMON.caps)).toEqual([{
      ref: { kind: "template-resource", id }, label: "雾城世界设定",
    }]);
    expect(restoreTemplateResourceCapabilities([
      { kind: "template-resource", id },
    ], EMPTY_SUMMON.caps)[0]?.label).toBe("模板资源 · v7");
  });

  it("keeps a failed v2 candidate selected while exposing v1 as the current usable version", () => {
    const candidate = { state: "failed" as const, version: 2, currentVersion: 1, versions: [1] };
    expect(hasLatestTemplateCandidate(candidate)).toBe(true);
    expect(initialTemplateResourceVersion(candidate)).toBe("");
    expect(templateResourceHistoryVersions(candidate)).toEqual([1]);
    expect(templateResourceHistoryVersions({ ...candidate, currentVersion: null, versions: [] })).toEqual([]);
  });
});
