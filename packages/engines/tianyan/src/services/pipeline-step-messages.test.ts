import { describe, it, expect } from "vitest";
import { buildOntologyMessage, buildSimConfigMessage, buildWorldviewAggregateMessage, buildGraphBuildMessage } from "./pipeline-step-messages.js";

describe("推演前置步骤消息（A1-A4，逐步推给用户）", () => {
  it("A1 聚合世界观消息", () => {
    const md = buildWorldviewAggregateMessage("诡异复苏，法则拼图", "镇魂将/屠夫", "黑佛网络、异调局");
    expect(md).toContain("步骤 1/8");
    expect(md).toContain("聚合世界观");
    expect(md).toContain("诡异复苏，法则拼图");
    expect(md).toContain("镇魂将/屠夫");
    expect(md).toContain("黑佛网络、异调局");
  });

  it("A2 本体生成消息", () => {
    const md = buildOntologyMessage(["角色", "势力", "地点", "概念"], ["OPPOSES", "ALLIED_WITH"], "都市诡异复苏爽文");
    expect(md).toContain("步骤 2/8");
    expect(md).toContain("本体结构");
    expect(md).toContain("| 实体类型 |");
    expect(md).toContain("角色");
    expect(md).toContain("势力");
    expect(md).toContain("地点");
    expect(md).toContain("OPPOSES");
    expect(md).toContain("ALLIED_WITH");
    expect(md).toContain("都市诡异复苏爽文");
  });

  it("A3 RAG 构建消息（启动天王引擎）", () => {
    const md = buildGraphBuildMessage(101, 1001, "向量+全文");
    expect(md).toContain("步骤 3/8");
    expect(md).toContain("RAG 构建");
    expect(md).toContain("101");
    expect(md).toContain("1001");
  });

  it("A4 模拟配置消息", () => {
    const md = buildSimConfigMessage(["微博", "起点书评区"], 72, 30, "热血升级流");
    expect(md).toContain("步骤 4/8");
    expect(md).toContain("模拟配置");
    expect(md).toContain("微博、起点书评区");
    expect(md).toContain("72");
    expect(md).toContain("30");
    expect(md).toContain("热血升级流");
  });
});
