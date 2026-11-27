import { describe, expect, it } from "vitest";
import { writingKnowledgeLabels } from "./writing-knowledge";

describe("writing knowledge display labels", () => {
  it("renders a new category from API metadata without any frontend dictionary", () => {
    const item = Object.freeze({ name: "DreamEcho", kind: "setting-type",
      displayName: { zh: "梦境回声", en: "Dream echo" },
      displayKind: { zh: "设定分类", en: "Setting type" } });
    expect(writingKnowledgeLabels(item, "zh")).toEqual({ name: "梦境回声", kind: "设定分类" });
    expect(writingKnowledgeLabels(item, "en")).toEqual({ name: "Dream echo", kind: "Setting type" });
    expect(item.name).toBe("DreamEcho");
  });
  it("retains a discovery even when optional translations are missing", () => {
    const item = { name: "新发现", kind: "setting-type" };
    expect(writingKnowledgeLabels(item, "zh")).toEqual(item);
    expect(writingKnowledgeLabels(item, "en")).toEqual(item);
  });
  it("keeps existing API responses readable during a non-disruptive upgrade", () => {
    expect(writingKnowledgeLabels({ name: "Resource", kind: "设定分类" }, "zh")).toEqual({ name: "资源", kind: "设定分类" });
    expect(writingKnowledgeLabels({ name: "none", kind: "climax" }, "zh")).toEqual({ name: "无爽点", kind: "爽点级别" });
    expect(writingKnowledgeLabels({ name: "small", kind: "climax" }, "en")).toEqual({ name: "Small", kind: "Climax level" });
  });
});
