import { describe, expect, it } from "vitest";
import { agentEditableProfileExtra, readAgentSkillAssetIds, SkillAssetIdsSchema } from "./persona-profile.js";

describe("智能体技能绑定", () => {
  it("uses decimal asset IDs, deduplicates and permits explicit unlink", () => {
    expect(readAgentSkillAssetIds({ skillAssetIds: ["12", "34", "12"] })).toEqual(["12", "34"]);
    expect(readAgentSkillAssetIds(undefined)).toEqual([]);
    expect(readAgentSkillAssetIds({ skillAssetIds: [] })).toEqual([]);
    for (const value of [[12], ["name"], ["01"], ["0"], ["9223372036854775808"], null]) {
      expect(SkillAssetIdsSchema.safeParse(value).success).toBe(false);
    }
    expect(SkillAssetIdsSchema.safeParse(Array(33).fill("12")).success).toBe(false);
  });

  it("protects associations and private memory on whole-profile writes", () => {
    expect(agentEditableProfileExtra({ voice: "沉稳", memoryDigest: { private: true }, realm: {}, branch: {}, skillAssetIds: ["12"] }))
      .toEqual({ voice: "沉稳" });
  });
});
