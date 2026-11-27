import { describe, it, expect } from "vitest";
import { buildRoundMessage } from "./round-message.js";

describe("buildRoundMessage（每轮舆情行为 → 用户消息）", () => {
  it("一轮所有行为(完整不过滤)格式化为消息", () => {
    const md = buildRoundMessage(12, [
      { agent_name: "王平", action_type: "create_post", action_args: { content: "黑佛网络就是校园贷黑手！" } },
      { agent_name: "黑佛催收员", action_type: "create_post", action_args: { content: "再敢乱说就让你好看" } },
      { agent_name: "路人甲", action_type: "like_post", action_args: {} },
      { agent_name: "吃瓜群众", action_type: "do_nothing", action_args: {} },
    ]);
    expect(md).toContain("舆情推演 · 第 12 轮");
    expect(md).toContain("王平 发帖：黑佛网络就是校园贷黑手！");
    expect(md).toContain("黑佛催收员 发帖：再敢乱说就让你好看");
    expect(md).not.toContain("路人甲"); // 点赞过滤
    expect(md).not.toContain("吃瓜群众"); // 无操作过滤
  });

  it("空行为返回空", () => {
    expect(buildRoundMessage(1, [])).toBe("");
  });
});
