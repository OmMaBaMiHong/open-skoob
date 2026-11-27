/**
 * 落盘序列化必须保留完整档案字段。
 *
 * 回归 2026-08-28 审计：saveRedditJson 是 twitter/reddit profiles 唯一的序列化器，
 * creation-pipeline 通过 getProfiles() 读它、建书链路再写进 agent_cards 和图谱。
 * 它此前只写 persona/bio，把模板生成的 appearance/goal/conflict/relationships/
 * growth 全砍掉——图谱里 49 个智能体这 5 个字段因此全是空的，且看不出是哪一步丢的。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WonderwallAgentProfile, WonderwallProfileGeneratorService } from "./profile-generator.js";

const FULL = new WonderwallAgentProfile({
  user_id: 1, user_name: "wanxiang", name: "万象公司",
  bio: "都市怪谈中的跨国生物公司",
  persona: "基因药剂公司，追求血肉飞升与永生",
  appearance: "玻璃幕墙总部，标志是缠绕的双螺旋",
  goal: "垄断生命改造技术",
  conflict: "内部激进派与保守派分歧，外部有监管与失控实验体",
  relationships: "与部分高官有利益输送；实验体部分叛逃",
  growth: "从制药公司走向公开的生命秩序统治者",
  abilities: ["基因编辑", "生物融合"],
  abilitiesText: "尖端基因编辑、批量生产强化药剂、覆盖城市的基因数据库",
  agent_type: "faction_leader",
  plot_participation: 80,
});

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "skoob-profiles-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function save(platform: string): Record<string, unknown> {
  const svc = Object.create(WonderwallProfileGeneratorService.prototype) as WonderwallProfileGeneratorService;
  const path = join(dir, `${platform}_profiles.json`);
  svc.saveProfiles([FULL], path, platform);
  return (JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>[])[0]!;
}

describe("saveProfiles —— 完整档案字段不许在落盘时丢", () => {
  it.each(["twitter", "reddit"])("%s saves the full generated bio beyond the former 500-character cap", platform => {
    const bio = "生成的完整人物档案。".repeat(1000);
    const profile = new WonderwallAgentProfile({ user_id: 3, user_name: "long", name: "长档案", bio, persona: "人物设定" });
    const svc = Object.create(WonderwallProfileGeneratorService.prototype) as WonderwallProfileGeneratorService;
    const path = join(dir, `${platform}_profiles.json`);
    svc.saveProfiles([profile], path, platform);
    expect(JSON.parse(readFileSync(path, "utf8"))[0].bio).toBe(bio);
  });
  for (const platform of ["twitter", "reddit"]) {
    it(`${platform}: appearance/goal/conflict/relationships/growth 全部落盘`, () => {
      const item = save(platform);
      expect(item.appearance).toBe(FULL.appearance);
      expect(item.goal).toBe(FULL.goal);
      expect(item.conflict).toBe(FULL.conflict);
      expect(item.relationships).toBe(FULL.relationships);
      expect(item.growth).toBe(FULL.growth);
    });
  }

  it("abilities 落的是模板描述，不是标签数组 —— AgentCard.abilities 要一段话", () => {
    const item = save("twitter");
    expect(item.abilities).toBe(FULL.abilitiesText);
    // 标签另存，两者互补，不互相顶掉。
    expect(item.ability_tags).toEqual(["基因编辑", "生物融合"]);
  });

  it("没有模板描述时用标签兜底，不留空", () => {
    const thin = new WonderwallAgentProfile({
      user_id: 2, user_name: "x", name: "封印物", bio: "b", persona: "p",
      abilities: ["火系异能", "空间系异能"],
    });
    const svc = Object.create(WonderwallProfileGeneratorService.prototype) as WonderwallProfileGeneratorService;
    const path = join(dir, "twitter_profiles.json");
    svc.saveProfiles([thin], path, "twitter");
    const item = (JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>[])[0]!;
    expect(item.abilities).toBe("火系异能、空间系异能");
  });
});
