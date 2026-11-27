import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WonderwallAgentProfile, WonderwallProfileGeneratorService } from "./profile-generator.js";

function makeProfiles(count: number): WonderwallAgentProfile[] {
  const profiles: WonderwallAgentProfile[] = [];
  for (let idx = 0; idx < count; idx++) {
    profiles.push(new WonderwallAgentProfile({
      user_id: idx,
      user_name: `agent_${idx}`,
      name: `角色${idx}`,
      bio: `角色${idx} 的简介`,
      persona: `角色${idx} 的性格描述`,
      age: 20 + idx,
      gender: "male",
      mbti: "INTJ",
      country: "China",
      interested_topics: ["topic1"],
    }));
  }
  return profiles;
}

describe("profile-generator save/get 一致性（P0-3 档案生成修复）", () => {
  it("twitter 平台 saveProfiles 后 getProfiles 能读回 JSON（修复 CSV/JSON 不一致）", () => {
    const simDir = mkdtempSync(join(tmpdir(), "tianyan-profile-"));
    const profiles = makeProfiles(3);
    const service = new WonderwallProfileGeneratorService(
      { generateText: async () => "{}" } as never,
      {} as never,
      null as never,
    );
    // 与 simulation-manager 相同的调用：twitter → twitter_profiles.csv（旧行为）
    service.saveProfiles(profiles, join(simDir, "twitter_profiles.csv"), "twitter");

    // 修复后必须同时产出 JSON，getProfiles("twitter") 才能读到
    const jsonPath = join(simDir, "twitter_profiles.json");
    expect(existsSync(jsonPath)).toBe(true);
    const parsed = JSON.parse(readFileSync(jsonPath, "utf-8")) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(3);
    expect(parsed[0].name).toBe("角色0");
    expect(parsed[0].persona).toContain("性格");
    // CSV 兼容保留（OASIS 外部格式）
    expect(existsSync(join(simDir, "twitter_profiles.csv"))).toBe(true);
  });

  it("reddit 平台 JSON 行为不变（回归）", () => {
    const simDir = mkdtempSync(join(tmpdir(), "tianyan-profile-reddit-"));
    const profiles = makeProfiles(2);
    const service = new WonderwallProfileGeneratorService(
      { generateText: async () => "{}" } as never,
      {} as never,
      null as never,
    );
    service.saveProfiles(profiles, join(simDir, "reddit_profiles.json"), "reddit");
    const parsed = JSON.parse(readFileSync(join(simDir, "reddit_profiles.json"), "utf-8")) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(2);
  });
});
