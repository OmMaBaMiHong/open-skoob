import { describe, it, expect } from "vitest";
import { buildSimulationDialogue } from "./simulation-dialogue.js";

const trajectory = {
  actions: [
    { agent_id: 0, agent_name: "王平", action_type: "create_post", action_args: { content: "黑佛网络就是校园贷黑手！" }, action_result: { success: true }, round: 1, platform: "twitter" },
    { agent_id: 1, agent_name: "黑佛催收员", action_type: "create_post", action_args: { content: "再敢乱说就让你好看" }, action_result: { success: true }, round: 1, platform: "twitter" },
    { agent_id: 0, agent_name: "王平", action_type: "do_nothing", action_args: {}, action_result: { success: true }, round: 2, platform: "twitter" },
    { agent_id: 2, agent_name: "记者小张", action_type: "quote_post", action_args: { content: "据传异调局介入调查" }, action_result: { success: true }, round: 2, platform: "twitter" },
    { agent_id: 3, agent_name: "吃瓜群众", action_type: "like_post", action_args: {}, action_result: { success: true }, round: 2, platform: "twitter" },
  ],
} as unknown as { actions: Array<Record<string, unknown>> };

describe("buildSimulationDialogue（仿真对话流：舆情推演 agent 发言时间线）", () => {
  it("按轮次组织 agent 发言(过滤 do_nothing/like 等无内容行为)", () => {
    const md = buildSimulationDialogue(trajectory);
    expect(md).toContain("舆情推演对话流");
    expect(md).toContain("第 1 轮");
    expect(md).toContain("王平：黑佛网络就是校园贷黑手！");
    expect(md).toContain("黑佛催收员：再敢乱说就让你好看");
    expect(md).toContain("第 2 轮");
    expect(md).toContain("记者小张：据传异调局介入调查");
    expect(md).not.toContain("do_nothing");
    expect(md).not.toContain("like_post");
  });

  it("空 actions 返回空", () => {
    expect(buildSimulationDialogue({ actions: [] } as never)).toBe("");
  });

  it("无内容的行为跳过", () => {
    const md = buildSimulationDialogue({ actions: [
      { agent_name: "路人", action_type: "create_post", action_args: {}, round: 1 },
    ] } as never);
    expect(md).toBe("");
  });
});
