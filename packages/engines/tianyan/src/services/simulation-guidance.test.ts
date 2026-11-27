import { describe, it, expect } from "vitest";
import { buildSimulationGuidance } from "./simulation-guidance.js";

const ontology = {
  entity_types: [
    { name: "角色", description: "小说人物", attributes: [] },
    { name: "势力", description: "组织", attributes: [] },
  ],
  relation_types: [
    { name: "OPPOSES", description: "敌对" },
  ],
  world_rules: [
    { rule: "诡异复苏，恶鬼寻找法则拼图", implication: "法则拼图集齐会重启末日" },
    { rule: "全民转职镇魂将等职业", implication: "普通人可转职获得能力" },
  ],
  analysis_summary: "都市诡异复苏背景下，王平从舔狗逆袭对抗黑佛网络的爽文主线",
};

describe("buildSimulationGuidance 仿真指导生成（P0-8）", () => {
  it("从 ontology 生成世界规则/基调/实体类型指导", () => {
    const guidance = buildSimulationGuidance({
      ontology,
      requirement: "写一本都市诡异复苏爽文",
    });
    expect(guidance).toContain("世界运行真相");
    expect(guidance).toContain("诡异复苏，恶鬼寻找法则拼图");
    expect(guidance).toContain("重启末日");
    expect(guidance).toContain("王平从舔狗逆袭"); // analysis_summary
    expect(guidance).toContain("角色"); // entity_types
    expect(guidance).toContain("势力");
  });

  it("含剧情方向（用户选定）", () => {
    const guidance = buildSimulationGuidance({
      ontology,
      requirement: "写一本都市诡异复苏爽文",
      direction: "热血升级流",
    });
    expect(guidance).toContain("热血升级流");
    expect(guidance).toContain("剧情方向");
  });

  it("空 ontology 不抛错（降级）", () => {
    const guidance = buildSimulationGuidance({
      ontology: {
        entity_types: [],
        relation_types: [],
        world_rules: [],
        analysis_summary: "",
      },
      requirement: "测试",
    });
    expect(typeof guidance).toBe("string");
    expect(guidance.length).toBeGreaterThan(0);
  });
});
