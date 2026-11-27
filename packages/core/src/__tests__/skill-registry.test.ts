import { describe, expect, it, vi } from "vitest";
import {
  createSkillRegistry,
  BUILTIN_CAPABILITY_SKILLS,
} from "../skills/index.js";

describe("capability skill registry", () => {
  it("uses the supplied catalogue without resurrecting uninstalled static builtins", () => {
    const registry = createSkillRegistry({ skills: [], loadSkill: async skill => skill });
    expect(registry.listSkills()).toEqual([]);
    expect(registry.resolveSkills({ sessionKind: 'book' }).usedSkills).toEqual([]);
  });
  it("keeps same-name assets distinct and loads only the chosen fixed reference", async () => {
    const base = BUILTIN_CAPABILITY_SKILLS[0]!;
    const load = vi.fn(async (skill: typeof base) => ({ ...skill, body: `asset ${skill.assetId} version ${skill.version}` }));
    const registry = createSkillRegistry({ skills: [
      { ...base, id: "deslop-zh", name: "用户规则", assetId: "41", version: 2, body: "" },
      { ...base, id: "deslop-zh", name: "内置规则", assetId: "42", version: 5, body: "" },
    ], loadSkill: load });
    const resolved = registry.resolveSkills({ requestedSkills: ["asset:41"], candidateSkills: ["asset:42"] });
    expect(resolved.forcedSkillIds).toEqual(["asset:41"]);
    expect(resolved.usedSkills.map(s => s.assetId)).toEqual(["41", "42"]);
    expect(load).not.toHaveBeenCalled();
    expect((await registry.loadSkill("asset:41"))?.body).toBe("asset 41 version 2");
    expect(load).toHaveBeenCalledOnce();
    expect(load.mock.calls[0]![0]).toMatchObject({ assetId: "41", version: 2 });
  });
  it("ships the built-in writing, play, film, and Tianmo direction skills", () => {
    const registry = createSkillRegistry();
    const ids = registry.listSkills().map((skill) => skill.id).sort();

    expect(ids).toEqual([
      "interactive-film-authoring",
      "longform-writing",
      "open-world-play",
      "strategist-romance",
      "tianmo-multiverse",
      "tianmo-urban-martial",
      "tianmo-weird-cosmic-horror",
      "tianmo-xianxia",
    ]);
    for (const skill of registry.listSkills().filter((item) => !item.sessionKinds.includes("tianmo") && !item.id.startsWith("strategist-"))) {
      expect(skill.contextNeeds.length).toBeGreaterThan(0);
      expect(skill.promptPacks.length).toBeGreaterThan(0);
    }

    const directionSkills = registry.resolveSkills({ sessionKind: "tianmo" }).usedSkills;
    expect(directionSkills.map((skill) => skill.name)).toEqual([
      "诸天无限流",
      "都市高武",
      "诡异灵异克苏鲁",
      "仙侠",
    ]);
    expect(directionSkills.every((skill) => skill.body.trim().length > 80)).toBe(true);
  });

  it("resolves forced skills even when the instruction would not auto-select them", () => {
    const registry = createSkillRegistry();

    const result = registry.resolveSkills({
      requestedSkills: ["interactive-film-authoring"],
      sessionKind: "chat",
      instruction: "随便聊聊这个故事标题",
    });

    expect(result.usedSkills.map((skill) => skill.id)).toEqual(["interactive-film-authoring"]);
    expect(result.forcedSkillIds).toEqual(["interactive-film-authoring"]);
    expect(result.missingSkillIds).toEqual([]);
  });

  it("reports unknown forced skills instead of silently dropping them", () => {
    const registry = createSkillRegistry();

    const result = registry.resolveSkills({
      requestedSkills: ["not-a-skill", "longform-writing"],
      instruction: "继续写下一章",
    });

    expect(result.usedSkills.map((skill) => skill.id)).toEqual(["longform-writing"]);
    expect(result.missingSkillIds).toEqual(["not-a-skill"]);
  });

  it("excludes disabled skills from automatic selection", () => {
    const registry = createSkillRegistry();

    const result = registry.resolveSkills({
      disabledSkills: ["interactive-film-authoring"],
      instruction: "把这个小说改成互动影游，做变量旗标和多结局",
    });

    expect(result.autoSkillIds).not.toContain("interactive-film-authoring");
    expect(result.usedSkills.map((skill) => skill.id)).not.toContain("interactive-film-authoring");
    expect(result.disabledSkillIds).toEqual(["interactive-film-authoring"]);
  });

  it("auto-selects skill candidates from session kind and natural-language instruction", () => {
    const registry = createSkillRegistry();

    expect(registry.resolveSkills({
      sessionKind: "play",
      instruction: "我走进旧图书馆，查看桌上的信",
    }).usedSkills.map((skill) => skill.id)).toEqual(["open-world-play"]);

    expect(registry.resolveSkills({
      sessionKind: "chat",
      instruction: "做一个互动影游，需要分支剧情、变量旗标和两个结局",
    }).usedSkills.map((skill) => skill.id)).toEqual(["interactive-film-authoring"]);

    expect(registry.resolveSkills({
      sessionKind: "book",
      instruction: "继续写下一章，注意伏笔一致性",
    }).usedSkills.map((skill) => skill.id)).toEqual(["longform-writing"]);
  });

  it("summons the romance strategist only by trigger words, never by session kind", () => {
    const registry = createSkillRegistry();
    const ids = (sessionKind: string, instruction: string) =>
      registry.resolveSkills({ sessionKind, instruction }).usedSkills.map((skill) => skill.id);

    expect(ids("chat", "帮我想想这个仙侠世界的宗门设定")).not.toContain("strategist-romance");
    expect(ids("book", "继续写下一章")).not.toContain("strategist-romance");
    expect(ids("chat", "我的cpu占用太高了")).not.toContain("strategist-romance");
    expect(ids("chat", "男女主的感情线该怎么推进")).toContain("strategist-romance");
  });

  it("keeps built-in manifests schema-valid at module load time", () => {
    expect(BUILTIN_CAPABILITY_SKILLS).toHaveLength(8);
  });
});
