import { describe, it, expect } from "vitest";
import { classifyAgentType, detectAbilities, detectSecondaryTypes, AGENT_TYPE_DEFS } from "./agent-type-classifier.js";

describe("classifyAgentType（P0-2 智能体类型划分）", () => {
  it("8 主类型配置齐全（配置化可新增）", () => {
    const ids = AGENT_TYPE_DEFS.map((d) => d.typeId);
    expect(ids).toEqual(
      expect.arrayContaining(["protagonist", "antagonist", "faction_leader", "ally_mentor", "supporting", "media", "specialist", "public", "background"]),
    );
    const protagonist = AGENT_TYPE_DEFS.find((d) => d.typeId === "protagonist")!;
    const pub = AGENT_TYPE_DEFS.find((d) => d.typeId === "public")!;
    expect(protagonist.plotWeight).toBeGreaterThan(pub.plotWeight);
  });

  it("主角参与度 99(核心权重最高)", () => {
    const r = classifyAgentType({ type: "Character", name: "主角王平" });
    expect(r.agentType).toBe("protagonist");
    expect(r.plotParticipation).toBe(99);
  });

  it("非角色实体(术法/器物/概念)→ 背景型低权重档(保留但降权)", () => {
    const ability = classifyAgentType({ type: "Ability", name: "舔狗术" });
    expect(ability.agentType).toBe("background");
    expect(ability.plotParticipation).toBeLessThanOrEqual(30);
    const item = classifyAgentType({ type: "Item", name: "铜钥匙" });
    expect(item.agentType).toBe("background");
    const concept = classifyAgentType({ type: "Concept", name: "规则怪谈" });
    expect(concept.agentType).toBe("background");
    // 角色类不受影响。
    expect(classifyAgentType({ type: "Character", name: "方雨晴" }).agentType).not.toBe("background");
  });

  it("势力/组织实体 → faction_leader（高参与度）", () => {
    const r = classifyAgentType({ type: "势力", name: "黑佛网络" });
    expect(r.agentType).toBe("faction_leader");
    expect(r.plotParticipation).toBeGreaterThan(50);
  });

  it("角色名含主角词 → protagonist（≥90）", () => {
    const r = classifyAgentType({ type: "角色", name: "主角王平" });
    expect(r.agentType).toBe("protagonist");
    expect(r.plotParticipation).toBeGreaterThanOrEqual(90);
  });

  it("角色名含反派 → antagonist", () => {
    expect(classifyAgentType({ type: "角色", name: "方雨晴(反派)" }).agentType).toBe("antagonist");
  });

  it("中文地点 → background，低参与度", () => {
    const r = classifyAgentType({ type: "地点", name: "青州大学" });
    expect(r.agentType).toBe("background");
    expect(r.plotParticipation).toBeLessThanOrEqual(30);
  });

  it("声明名单优先:萧炎(无主角关键词)按声明权重归主角型(群像多主角)", () => {
    const cores = [
      { name: "萧炎", weight: 95 },
      { name: "林动", weight: 88 },
    ];
    const r1 = classifyAgentType({ type: "角色", name: "萧炎" }, cores);
    expect(r1.agentType).toBe("protagonist");
    expect(r1.plotParticipation).toBe(95);
    const r2 = classifyAgentType({ type: "角色", name: "林动" }, cores);
    expect(r2.agentType).toBe("protagonist");
    expect(r2.plotParticipation).toBe(88);
  });

  it("声明名单优先于非角色类型降权(主角名单里的术法仍是主角)", () => {
    const cores = [{ name: "金手指系统", weight: 90 }];
    const r = classifyAgentType({ type: "Ability", name: "金手指系统" }, cores);
    expect(r.agentType).toBe("protagonist");
    expect(r.plotParticipation).toBe(90);
  });

  it("名单外的角色不受影响(仍按关键词/默认分类)", () => {
    const cores = [{ name: "萧炎", weight: 95 }];
    const r = classifyAgentType({ type: "角色", name: "药老" }, cores);
    expect(r.agentType).not.toBe("protagonist");
  });

  it("媒体/修行者关键词 → media/specialist", () => {
    expect(classifyAgentType({ type: "角色", name: "记者小王" }).agentType).toBe("media");
    expect(classifyAgentType({ type: "角色", name: "火系异能者" }).agentType).toBe("specialist");
  });
});

describe("detectAbilities（P1-16 混合智能体：多能力）", () => {
  it("异能者多系（火+空间）", () => {
    const abilities = detectAbilities({ type: "角色", name: "李火", attributes: { 能力: "火系异能、空间系异能" } });
    expect(abilities).toContain("火系异能");
    expect(abilities).toContain("空间系异能");
  });

  it("修行者分支（剑修+符修）", () => {
    const abilities = detectAbilities({ type: "角色", name: "剑符子", attributes: { 功法: "剑修,符修" } });
    expect(abilities).toContain("剑修");
    expect(abilities).toContain("符修");
  });

  it("无能力信息返回空", () => {
    expect(detectAbilities({ type: "角色", name: "食堂阿姨", attributes: {} })).toEqual([]);
  });
});

describe("detectSecondaryTypes（P1-16 混合智能体：多身份）", () => {
  it("主播/网红 → media 次类型", () => {
    expect(detectSecondaryTypes({ type: "角色", name: "修仙主播", attributes: {} })).toContain("media");
  });

  it("势力官方账号 → media 次类型", () => {
    expect(detectSecondaryTypes({ type: "势力", name: "黑佛网络官方账号", attributes: {} })).toContain("media");
  });

  it("无次类型返回空", () => {
    expect(detectSecondaryTypes({ type: "角色", name: "王平", attributes: {} })).toEqual([]);
  });
});

it("supports canonical and Chinese entity categories without using public as fallback", () => {
  for (const type of ["location", "地点", "Resource", "artifact"]) expect(classifyAgentType({ name: "主体", type }).agentType).toBe("background");
  expect(classifyAgentType({ name: "主体", type: "character" }).agentType).toBe("supporting");
  expect(classifyAgentType({ name: "主体", type: "faction" }).agentType).toBe("faction_leader");
  expect(classifyAgentType({ name: "无名", type: "未登记类别" }).agentType).toBe("public");
});
