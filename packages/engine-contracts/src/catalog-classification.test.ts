import { describe, expect, it } from "vitest";
import { skillCatalogGroup, normalizeAgentClassification, normalizeAgentKind, agentKindLabel, agentKindAliases } from "./catalog-classification.js";

describe("用途和实体分类", () => {
  it("custom IDs use explicit purpose; source teams cannot become ordinary advisers", () => {
    expect(skillCatalogGroup({ id: "relationship-coach", catalogGroup: "strategist", source: "project" })).toBe("strategist");
    expect(skillCatalogGroup({ id: "strategist-romance" })).toBe("strategist");
    expect(skillCatalogGroup({ id: "chapter-quality-gate" })).toBe("quality");
    expect(skillCatalogGroup({ id: "novel-source-bk", catalogGroup: "strategist" })).toBe("source-team");
    expect(skillCatalogGroup({ id: "custom", sourceGraphId: "bk", catalogGroup: "strategist" })).toBe("source-team");
  });
  it("normalizes aliases without guessing entity kind from plot role", () => {
    expect(normalizeAgentClassification({ kind: "Location", agentType: "Location" })).toEqual({ kind: "location", agentType: "background" });
    expect(normalizeAgentClassification({ kind: "character", agentType: "Organization" })).toEqual({ kind: "organization", agentType: "faction_leader" });
    expect(normalizeAgentClassification({ kind: "character", agentType: "faction_leader" })).toEqual({ kind: "character", agentType: "faction_leader" });
    expect(normalizeAgentClassification({ kind: "梦境载体", agentType: "一次性配角" })).toEqual({ kind: "梦境载体", agentType: "一次性配角" });
    expect(normalizeAgentKind(" Item ")).toBe("artifact");
    expect(agentKindLabel("Location")).toBe("地点");
    expect(agentKindAliases("Location")).toEqual(["location", "地点", "地图"]);
    expect(agentKindAliases("梦境载体")).toEqual([]);
    expect(normalizeAgentClassification({ kind: "constructor", agentType: "toString" })).toEqual({ kind: "constructor", agentType: "toString" });
    expect(agentKindLabel("constructor")).toBe("constructor");
  });
  it("keeps legacy published source hints in the mother-book category", () => {
    expect(skillCatalogGroup({ id: "source-template", toolHints: ["novel-index", "tianwang-license:research-only"] })).toBe("source-team");
    expect(skillCatalogGroup({ id: "method", toolHints: ["web_search"] })).not.toBe("source-team");
  });

});
