import { describe, expect, it } from "vitest";
import {
  buildActivationMd,
  buildAgentsMdFromParsed,
  buildTianyanConfigFiles,
  parseActivationConfig,
  parseAgentConfigs,
  parseOntologyConfig,
  parseProjectConfig,
} from "./tianyan-config-files.js";

describe("buildTianyanConfigFiles", () => {
  it("generates ontology, project and agent config files as editable markdown", () => {
    const files = buildTianyanConfigFiles({
      ontology: {
        entity_types: [{ name: "角色", description: "人物角色", attributes: ["role", "background"] }],
        relation_types: [{ name: "OPPOSES", description: "对抗" }],
        world_rules: [{ rule: "异常以规则形式存在", implication: "未知永远大于结论" }],
        analysis_summary: "都市灵异，规则怪谈。",
      },
      project: {
        title: "吞运",
        genre: "都市灵异/诡异复苏",
        platform: "tomato",
        targetChapters: 500,
        chapterWordCount: 2000,
        language: "zh",
        storyDirection: "suspense",
      },
      agents: [
        { agent_id: 0, name: "诡异根源", username: "_730", description: "规则之下众生皆棋", user_char: "行走的规则体" },
      ],
    });

    expect(files.map((f) => f.file)).toEqual([
      "tianyan/ontology.md",
      "tianyan/project_config.md",
      "tianyan/agent_configs.md",
    ]);

    const ontology = files[0]!.content;
    expect(ontology).toContain("# 本体配置");
    expect(ontology).toContain("角色");
    expect(ontology).toContain("OPPOSES");
    expect(ontology).toContain("异常以规则形式存在");
    expect(ontology).toContain("都市灵异，规则怪谈。");

    const project = files[1]!.content;
    expect(project).toContain("# 项目配置");
    expect(project).toContain("吞运");
    expect(project).toContain("500");
    expect(project).toContain("2000");

    const agents = files[2]!.content;
    expect(agents).toContain("# 智能体配置");
    expect(agents).toContain("诡异根源");
    /* 表格是名册字段的可编辑视图（名字/分类/档位/目标/简介/人设/剧情参与/流派标签）。
       @handle 属于用户智能体、不是名册字段，所以不在这张表里。 */
    expect(agents).toContain("诡异根源");
    expect(agents).toContain("规则之下众生皆棋");
  });

  it("tolerates empty ontology and agent lists", () => {
    const files = buildTianyanConfigFiles({
      ontology: { entity_types: [], relation_types: [], world_rules: [], analysis_summary: "" },
      project: { title: "空书" },
      agents: [],
    });
    expect(files).toHaveLength(3);
    expect(files[2]!.content).toContain("# 智能体配置");
    expect(files[2]!.content).toContain("暂无");
  });

  it("writes narrative mode + core protagonists into project config", () => {
    const files = buildTianyanConfigFiles({
      ontology: { entity_types: [], relation_types: [], world_rules: [] },
      project: {
        title: "吞运",
        storyDirection: "群像权谋",
        narrativeMode: "ensemble",
        protagonists: [
          { name: "萧炎", weight: 95 },
          { name: "林动", weight: 88 },
        ],
      },
      agents: [],
    });
    const project = files[1]!.content;
    expect(project).toContain("| 叙事模式 | 群像文(多核心) |");
    expect(project).toContain("## 核心主角");
    expect(project).toContain("| 萧炎 | 95 |");
    expect(project).toContain("| 林动 | 88 |");
  });

  it("generates activation config truth file when provided", () => {
    const files = buildTianyanConfigFiles({
      ontology: { entity_types: [], relation_types: [], world_rules: [] },
      project: { title: "吞运" },
      agents: [],
      activation: {
        narrativeDirection: "群像权谋",
        hotTopics: ["萧炎 vs 魂殿", "炎盟扩张"],
        activationPosts: [{ author: "萧炎", content: "三十年河东,三十年河西" }],
      },
    });
    expect(files.map((f) => f.file)).toEqual([
      "tianyan/ontology.md",
      "tianyan/project_config.md",
      "tianyan/agent_configs.md",
      "tianyan/activation.md",
    ]);
    const activation = files[3]!.content;
    expect(activation).toContain("# 初始激活编排");
    expect(activation).toContain("## 叙事引导方向");
    expect(activation).toContain("群像权谋");
    expect(activation).toContain("- 萧炎 vs 魂殿");
    expect(activation).toContain("1. **萧炎**：三十年河东,三十年河西");
  });

  it("parses ontology config back to structured form (visual preview)", () => {
    const files = buildTianyanConfigFiles({
      ontology: {
        entity_types: [{ name: "角色", description: "人物角色", attributes: ["role", "background"] }],
        relation_types: [{ name: "OPPOSES", description: "对抗" }],
        world_rules: [{ rule: "异常以规则形式存在", implication: "未知永远大于结论" }],
        analysis_summary: "都市灵异，规则怪谈。",
      },
      project: { title: "吞运" },
      agents: [],
    });
    const parsed = parseOntologyConfig(files[0]!.content);
    expect(parsed.analysisSummary).toContain("都市灵异");
    expect(parsed.entityTypes).toEqual([{ name: "角色", description: "人物角色", attributes: "role, background" }]);
    expect(parsed.relationTypes).toEqual([{ name: "OPPOSES", description: "对抗" }]);
    expect(parsed.worldRules).toEqual([{ rule: "异常以规则形式存在", implication: "未知永远大于结论" }]);
  });

  it("parses project config back to structured form (round-trip)", () => {
    const files = buildTianyanConfigFiles({
      ontology: { entity_types: [], relation_types: [], world_rules: [] },
      project: {
        title: "吞运",
        genre: "都市灵异",
        targetChapters: 500,
        chapterWordCount: 2000,
        storyDirection: "群像权谋",
        narrativeMode: "ensemble",
        protagonists: [{ name: "萧炎", weight: 95 }],
      },
      agents: [],
    });
    const parsed = parseProjectConfig(files[1]!.content);
    expect(parsed.title).toBe("吞运");
    expect(parsed.genre).toBe("都市灵异");
    expect(parsed.targetChapters).toBe(500);
    expect(parsed.chapterWordCount).toBe(2000);
    expect(parsed.storyDirection).toBe("群像权谋");
    expect(parsed.narrativeMode).toBe("ensemble");
    expect(parsed.protagonists).toEqual([{ name: "萧炎", weight: 95 }]);
  });

  it("parses agent configs back to structured cards (round-trip)", () => {
    const files = buildTianyanConfigFiles({
      ontology: { entity_types: [], relation_types: [], world_rules: [] },
      project: { title: "吞运" },
      agents: [
        { agent_id: 0, name: "萧炎", username: "xiao_yan", agent_type: "主角型", description: "炎帝", user_char: "气运之子" },
        { agent_id: 1, name: "林动", agent_type: "主角型", country: "天玄大陆", description: "符师", user_char: "扮猪吃虎" },
      ],
    });
    const parsed = parseAgentConfigs(files[2]!.content);
    expect(parsed).toHaveLength(2);
    // 表格只承载这几列，username / country 已不属于这个格式（也从类型上删了）。
    expect(parsed[0]).toMatchObject({ name: "萧炎", agentType: "主角型", description: "炎帝", persona: "气运之子" });
    expect(parsed[1]).toMatchObject({ name: "林动", agentType: "主角型", persona: "扮猪吃虎" });

    // 编辑后回写:再解析应保持一致。
    const rewritten = buildAgentsMdFromParsed(parsed);
    const reParsed = parseAgentConfigs(rewritten);
    expect(reParsed).toEqual(parsed);
  });

  it("parses activation config back to structured form (round-trip)", () => {
    const md = buildActivationMd({
      narrativeGuidance: "都市灵异,规则怪谈,主角靠铜钥匙探秘旧宅。",
      narrativeDirection: "群像权谋",
      hotTopics: ["萧炎 vs 魂殿", "炎盟扩张"],
      activationPosts: [
        { author: "萧炎", content: "三十年河东,三十年河西" },
        { author: "林动", content: "我命由我不由天" },
      ],
    });
    const parsed = parseActivationConfig(md);
    expect(parsed.narrativeGuidance).toContain("都市灵异");
    expect(parsed.narrativeDirection).toBe("群像权谋");
    expect(parsed.hotTopics).toEqual(["萧炎 vs 魂殿", "炎盟扩张"]);
    expect(parsed.activationPosts).toEqual([
      { author: "萧炎", content: "三十年河东,三十年河西" },
      { author: "林动", content: "我命由我不由天" },
    ]);
  });
});
