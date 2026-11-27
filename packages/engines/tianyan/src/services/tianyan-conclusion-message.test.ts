import { describe, expect, it } from "vitest";
import { buildTianyanConclusionMessage } from "./tianyan-conclusion-message";

describe("buildTianyanConclusionMessage（推演完成结论消息）", () => {
  it("空 trajectory 也生成结论（轮次/agent/行为统计）", () => {
    const md = buildTianyanConclusionMessage({}, 72);
    expect(md).toContain("推演完成");
    expect(md).toContain("72 轮舆情推演");
    expect(md).toContain("结论");
  });

  it("含行为/转折点时聚合舆论走向与关键事件", () => {
    const trajectory = {
      agent_configs: [{ name: "a" }, { name: "b" }],
      actions: [
        { round: 1, agent_name: "王平", action_type: "post", action_args: { content: "黑佛网络就是校园贷黑手" } },
        { round: 2, agent_name: "记者小张", action_type: "post", action_args: { content: "异调局介入调查" } },
        { round: 3, agent_name: "黑佛网络", action_type: "post", action_args: { content: "声明辟谣" } },
      ],
      turning_points: [{ round: 2, label: "异调局介入，舆论转向" }],
    };
    const md = buildTianyanConclusionMessage(trajectory, 72);
    expect(md).toContain("2 个智能体");
    expect(md).toContain("3 个行为事件");
    expect(md).toContain("1 个转折点");
    expect(md).toContain("舆论走向");
    expect(md).not.toContain("### 关键事件");
    expect(md).toContain("异调局介入，舆论转向");
    expect(md).toContain("### 结论");
  });
});
