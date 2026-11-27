import { describe, expect, it } from "vitest";
import type { CapabilitySkillManifest } from "../skills/types.js";
import { createSkillRegistry } from "../skills/registry.js";
import { resolveSessionSkills, sessionSkillCandidates } from "../agent/session-skill-freeze.js";

const skill = (id: string, overrides: Partial<CapabilitySkillManifest> = {}): CapabilitySkillManifest => ({
  id,
  name: id,
  source: "project",
  description: `${id} description`,
  whenToUse: `when ${id}`,
  triggers: [],
  sessionKinds: [],
  contextNeeds: [],
  promptPacks: [],
  toolHints: [],
  body: `${id} body`,
  ...overrides,
} as CapabilitySkillManifest);

describe("会话级稳定技能集（resolveSessionSkills）", () => {
  it("keeps comic methods out of novel auto candidates while preserving explicit selections", () => {
    const classified = [
      skill("novel-method", { assetId: "31", creationDomains: ["novel"] }),
      skill("comic-method", { assetId: "32", creationDomains: ["motion_comic"], body: "漫剧方法" }),
      skill("shared-method", { assetId: "33", creationDomains: ["general"] }),
      skill("unclassified-method", { assetId: "34", creationDomains: [] }),
    ];
    expect(sessionSkillCandidates(classified, "book")).toEqual(["asset:31", "asset:33"]);
    expect(sessionSkillCandidates(classified, "chat")).toEqual(["asset:31", "asset:32", "asset:33", "asset:34"]);
    const result = resolveSessionSkills(createSkillRegistry({ skills: classified }), { sessionKind: "book", requestedSkills: ["asset:32"] });
    expect(result.forcedSkillIds).toContain("asset:32");
    expect(result.usedSkills.find(item => item.assetId === "32")?.body).toBe("漫剧方法");
  });
  const extra = [
    skill("zz-trigger", { triggers: ["第五章"] }),
    skill("zz-book-only", { sessionKinds: ["book"] }),
    skill("zz-play-only", { sessionKinds: ["play"] }),
  ];

  it("auto 集与这条消息说什么无关：首条说「你好」也不会丢掉之后才触发的技能", () => {
    const candidates = sessionSkillCandidates(extra, "book");
    expect(candidates).toEqual(["zz-trigger", "zz-book-only"]);
    const registry = createSkillRegistry({ skills: extra });
    const first = resolveSessionSkills(registry, { sessionKind: "book" });
    const again = resolveSessionSkills(registry, { sessionKind: "book" });
    expect(first.usedSkills.map((s) => s.id)).toEqual(again.usedSkills.map((s) => s.id));
    expect(first.autoSkillIds).toContain("zz-trigger");
    expect(first.autoSkillIds).toContain("zz-book-only");
    expect(first.autoSkillIds).not.toContain("zz-play-only");
  });

  it("forced 以本轮请求为准：取消勾选即移除；版本以注册表当前 manifest 为准", () => {
    const v1 = createSkillRegistry({ skills: [...extra, skill("zz-forced", { version: 1, body: "old" })] });
    const on = resolveSessionSkills(v1, { sessionKind: "book", requestedSkills: ["zz-forced"] });
    expect(on.forcedSkillIds).toEqual(["zz-forced"]);
    const off = resolveSessionSkills(v1, { sessionKind: "book" });
    expect(off.forcedSkillIds).toEqual([]);
    expect(off.usedSkills.some((s) => s.id === "zz-forced")).toBe(false);

    const v2 = createSkillRegistry({ skills: [...extra, skill("zz-forced", { version: 2, body: "new" })] });
    const upgraded = resolveSessionSkills(v2, { sessionKind: "book", requestedSkills: ["zz-forced"] });
    expect(upgraded.usedSkills.find((s) => s.id === "zz-forced")?.body).toBe("new");
  });

  it("disabled 即时生效", () => {
    const registry = createSkillRegistry({ skills: extra });
    const resolved = resolveSessionSkills(registry, { sessionKind: "book", disabledSkills: ["zz-trigger"] });
    expect(resolved.usedSkills.some((s) => s.id === "zz-trigger")).toBe(false);
    expect(resolved.disabledSkillIds).toEqual(["zz-trigger"]);
  });
});
