import { describe, expect, it } from "vitest";
import { PROFILE_HEADING, RedditPromptBuilder, TwitterPromptBuilder } from "./prompts.js";

const lin = { name: "林簿", userName: "linbu", bio: "旧城修表人", personality: "克制的记账人，寻找失去的姓名" };
const su = { name: "苏醒", userName: "suxing", bio: "邮差", personality: "胆小但执拗" };

describe("social media prompt builders", () => {
  // DeepSeek 按消息前缀缓存：名字原来在模板第 3 行，每个智能体从这里就分叉，
  // 后面上千 token 的公共平台说明全部算未命中。
  it.each([["twitter", new TwitterPromptBuilder()], ["reddit", new RedditPromptBuilder()]] as const)(
    "%s shared prompt carries no personal data, so every agent shares the prefix",
    (_platform, builder) => {
      expect(builder.buildSystemPrompt(lin)).toBe(builder.buildSystemPrompt(su));
      expect(builder.buildSystemPrompt(lin)).not.toContain("林簿");
    },
  );

  // 原 Python 版只读 profile.other_info.user_profile，Skoob 的 bio/personality 被静默丢掉。
  it("puts name, bio and persona into the per-agent profile block", () => {
    const block = new TwitterPromptBuilder().buildProfileBlock(lin);
    expect(block.startsWith(PROFILE_HEADING)).toBe(true);
    expect(block).toContain("林簿");
    expect(block).toContain("旧城修表人");
    expect(block).toContain("寻找失去的姓名");
  });
});
