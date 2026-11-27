/**
 * 技能装载 —— 技能跟着人走。
 *
 * 原来这组用例铺 `<root>/.skoob/skills`、`~/.skoob/skills`、`SKOOB_SKILL_DIRS`
 * 三处目录，断言装载器能扫到。那套东西整体没了：扫磁盘意味着**谁登录都能拿到
 * 机器上的全部技能**，订阅关系形同虚设。现在只认库里的订阅。
 *
 * 留下的是「SKILL.md 正文 → 技能清单」这份解析：格式要求跟来源无关，
 * 库里读出来的字符串走的还是这一份。
 */
import { describe, expect, it } from "vitest";
import {
  createSkillRegistry,
  loadConfiguredCapabilitySkills,
  parseSkillManifest,
} from "../skills/index.js";

const DETECTIVE = [
  "---",
  "id: detective-play",
  "name: Detective Play",
  "description: Detective evidence and suspect-board play.",
  "whenToUse: Use for open-world detective play and evidence ledgers.",
  "triggers:",
  "  - 侦探",
  "  - evidence",
  "sessionKinds:",
  "  - play",
  "promptPacks:",
  "  - detective.play",
  "toolHints:",
  "  - play_step",
  "contextNeeds:",
  "  - id: evidence-ledger",
  "    purpose: Preserve suspect, clue, and evidence chain state.",
  "    sources:",
  "      - world/evidence.md",
  "    tier: protected",
  "    appliesTo:",
  "      - play_step",
  "    retrieval: semantic",
  "---",
  "",
  "Use evidence chains; do not turn clues into generic atmosphere.",
].join("\n");

describe("技能清单解析", () => {
  it("带正文的 SKILL.md → 完整清单", () => {
    const skill = parseSkillManifest(DETECTIVE, "db");
    expect(skill).toMatchObject({
      id: "detective-play",
      source: "db",
      promptPacks: ["detective.play"],
      body: expect.stringContaining("Use evidence chains"),
    });
    expect(skill.contextNeeds.map((need) => need.id)).toContain("evidence-ledger");
  });

  it("解析出来的技能能直接进注册表", () => {
    const registry = createSkillRegistry({ skills: [parseSkillManifest(DETECTIVE, "db")] });
    const resolved = registry.resolveSkills({ requestedSkills: ["detective-play"] });
    expect(resolved.usedSkills.map((skill) => skill.id)).toEqual(["detective-play"]);
    expect(resolved.forcedSkillIds).toEqual(["detective-play"]);
  });

  it("没有 frontmatter → 报错，而不是当成空技能收下", () => {
    expect(() => parseSkillManifest("just a body", "db")).toThrow(/frontmatter/);
  });

  it("只有 frontmatter 没有正文 → 合法，正文为空字符串", () => {
    // 平台内置的英文能力技能（longform-writing 等）入库时就是纯清单，
    // 意图全在 description/whenToUse/promptPacks 里，不能因为正文为空拒收。
    const skill = parseSkillManifest(
      ['---', 'id: "longform-writing"', 'name: "Longform Writing"', 'description: "Long-form serial novel creation."', '---', ''].join("\n"),
      "db",
    );
    expect(skill).toMatchObject({ id: "longform-writing", body: "" });
  });
});

describe("loadConfiguredCapabilitySkills", () => {
  /*
   * 没有身份就是空清单。这条挂了等于「未登录也能用全部技能」——
   * 订阅这套东西就白做了。
   */
  it("没有当前用户 → 空清单，不抛", async () => {
    const loaded = await loadConfiguredCapabilitySkills();
    expect(loaded.skills).toEqual([]);
    expect(loaded.diagnostics).toEqual([]);
  });
});
