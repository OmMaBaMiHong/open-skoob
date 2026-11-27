import { describe, it, expect } from "vitest";
import { buildAgentProfilesMessage } from "./agent-profiles-message.js";

const profiles = [
  { name: "王平", agent_type: "protagonist", plot_participation: 95, bio: "山村少年，逆袭宇宙霸主", persona: "隐忍果决" },
  { name: "黑佛网络", agent_type: "faction_leader", plot_participation: 80, bio: "靠放贷修仙的邪恶公司", persona: "官方口径" },
  { name: "食堂阿姨", agent_type: "public", bio: "目击催收的路人", persona: "围观" },
];

describe("buildAgentProfilesMessage（P0-1b 智能体画像消息）", () => {
  it("生成画像卡片消息（名字/类型/bio/persona）", () => {
    const md = buildAgentProfilesMessage(profiles);
    expect(md).toContain("智能体配置");
    expect(md).toContain("王平");
    expect(md).toContain("主角型");
    expect(md).toContain("参与度");
    expect(md).toContain("逆袭宇宙霸主");
    expect(md).toContain("隐忍果决");
    expect(md).toContain("黑佛网络");
    expect(md).toContain("势力代表型");
  });

  it("空 profiles 返回空", () => {
    expect(buildAgentProfilesMessage([])).toBe("");
  });
});
