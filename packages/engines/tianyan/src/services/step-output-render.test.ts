import { describe, it, expect } from "vitest";
import { renderCreationStepOutput } from "./step-output-render.js";

const outlineOutput = {
  volumeMap: "全书大纲正文…",
  pendingHooks: "黑佛种子契约…",
  bigCycles: [
    { id: "B1", title: "校园惊变：舔狗觉醒", chapterRange: "1-80章", goal: "王平觉醒吞运狗，反杀方雨晴", volume: { name: "青州大学", region: "青州市大学城", factions: "黑佛网络、异调局", constraints: "校园规则" } },
    { id: "B2", title: "都市诡影：势力初现", chapterRange: "81-160章", goal: "王平进入青州市区", volume: { name: "青州市区", region: "青州市城区", factions: "异调局、黑佛网络", constraints: "都市规则" } },
  ],
};

describe("renderCreationStepOutput（产出文档式渲染，非 raw JSON）", () => {
  it("outline:bigCycles → 文档式(### 标题 + 键值),不用 JSON", () => {
    const md = renderCreationStepOutput(outlineOutput, "outline");
    expect(md).toContain("### B1 校园惊变：舔狗觉醒（1-80章）");
    expect(md).toContain("目标：王平觉醒吞运狗，反杀方雨晴");
    expect(md).toContain("卷·地图：青州大学（青州市大学城）");
    expect(md).toContain("势力：黑佛网络、异调局");
    expect(md).toContain("约束：校园规则");
    expect(md).toContain("### B2 都市诡影：势力初现（81-160章）");
    expect(md).not.toContain('"id":"B1"'); // 不是 raw JSON
  });

  it("worldview → storyFrame/bookRules 直接文本", () => {
    const md = renderCreationStepOutput({ storyFrame: "诡异复苏世界", bookRules: "法则拼图重启末日" }, "worldview");
    expect(md).toContain("诡异复苏世界");
    expect(md).toContain("法则拼图重启末日");
  });

  it("character:roles → 角色卡(### 名字 + 内容)", () => {
    const md = renderCreationStepOutput({
      roles: [
        { tier: "major", name: "王平", content: "山村少年，逆袭宇宙霸主" },
        { tier: "minor", name: "食堂阿姨", content: "目击催收的路人" },
      ],
    }, "character");
    expect(md).toContain("### 王平（主角）");
    expect(md).toContain("山村少年，逆袭宇宙霸主");
    expect(md).toContain("### 食堂阿姨（配角）");
  });

  it("title_synopsis → 候选书名列表 + 简介", () => {
    const md = renderCreationStepOutput({
      candidates: [{ title: "我的吞运狗", corePromise: "吞运逆袭", reason: "直白" }],
      synopsis: "大学生王平…",
    }, "title_synopsis");
    expect(md).toContain("我的吞运狗");
    expect(md).toContain("大学生王平");
  });

  it("结构化字段不全 JSON.stringify(通用键值回退)", () => {
    const md = renderCreationStepOutput({ someObject: { a: 1, b: 2 } }, "unknown");
    expect(md).toContain("a");
    expect(md).toContain("1");
    expect(md).not.toContain('{"a":1');
  });
});
