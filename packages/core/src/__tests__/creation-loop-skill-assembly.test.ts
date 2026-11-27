import * as promptLibrary from "../creation-loop/prompt-library.js";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as platformTemplates from "../creation-loop/platform-templates.js";
import {
  getModeSkill,
  getChapterWritingStyleRules,
  getOrchestrationSkill,
  getStepSkillProtocol,
  listSkillFiles,
  renderSkill,
  summarizeSkill,
  STEP_SKILL_ORDER,
  SKILLS_ROOT,
  type CreationStep,
} from "../creation-loop/skill-assembly.js";

const REAL_SKILLS_ROOT = SKILLS_ROOT;

it("uses the validated platform template in the runtime skill protocol", async () => {
  const content = platformTemplates.defaultCreationTemplate("title_synopsis") + "\n平台运营保存的新写法\n";
  const route = vi.spyOn(promptLibrary, "resolveStepPrompt").mockResolvedValue(null);
  const read = vi.spyOn(platformTemplates, "readPlatformTemplateOverride").mockResolvedValue(content);
  try {
    const protocol = await getStepSkillProtocol("title_synopsis");
    expect(protocol.markdown).toContain("平台运营保存的新写法");
    expect(protocol.sourcePath).toBe("platform:title_synopsis");
  } finally { read.mockRestore(); route.mockRestore(); }
});

let tempRoot: string;

beforeEach(() => {
  tempRoot = join(tmpdir(), `creation-skill-assembly-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tempRoot, { recursive: true });
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function writeSkill(fileName: string, frontmatter: Record<string, string>, markdown: string): string {
  const path = join(tempRoot, fileName);
  const header = Object.entries(frontmatter)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  writeFileSync(path, `---\n${header}\n---\n\n${markdown}`, "utf8");
  return path;
}

const VALID_FRONTMATTER: Record<string, string> = {
  name: "worldbuilding",
  description: "Use when generating or regenerating the worldview.",
  license: "MIT",
  kind: "step",
  runtime: "required",
  canonical_step: "worldview",
};

const VALID_BODY = `# 世界观设定 Skill

> 系统内置阶段 Skill。

## 目标

- 建立世界规则

## 必含信息

- 世界规则

## 执行规范

- 规则必须一致

## 输出格式

- 输出 Markdown

## 质量验收

- 无自相矛盾
`;

function validStepFile(fileName = "世界观设定-Skill.md"): string {
  return writeSkill(fileName, VALID_FRONTMATTER, VALID_BODY);
}

function frontmatterLines(frontmatter: Record<string, string>): string {
  return Object.entries(frontmatter).map(([k, v]) => `${k}: ${v}`).join("\n");
}

describe("real skill files", () => {
  it("keeps the merged style rules in the chapter skill without leaking its output contract into WriterAgent", async () => {
    const protocol = await getStepSkillProtocol("chapter_write", REAL_SKILLS_ROOT);
    const rules = getChapterWritingStyleRules();
    expect(protocol.markdown).toContain(rules);
    // 2026-10-07 老板定稿：Skill 只写正向范式，禁令与字节配额表述已全部移除
    for (const must of [
      "去 AI 味只调整表达", "章纲事件、人物已知事实、道具归属、时间线与伏笔因果保持原样",
      "心理活动口语化、直觉化", "细节写后文用得上的", "判断留给读者从情境得出",
    ]) expect(rules, must).toContain(must);
    for (const gone of ["≤ 2 处/千字", "禁止「——」", "出现即判违规", "❌"]) {
      expect(rules, gone).not.toContain(gone);
    }
    expect(rules).not.toContain("## 输出格式");
    expect(rules).not.toContain("只输出小说章节正文");
    expect(protocol.markdown).not.toContain("强指纹任两项越界即打回改写");
  });

  it("parses all six transplanted step skills", async () => {
    const expected: ReadonlyArray<[CreationStep, string, string]> = [
      ["worldview", "世界观设定-Skill.md", "世界观设定 Skill"],
      ["title_synopsis", "小说书名与简介-Skill.md", "小说书名与简介 Skill"],
      ["outline", "全书大纲-Skill.md", "全书大纲 Skill"],
      ["character", "角色设计-Skill.md", "角色设计 Skill"],
      ["chapter_plan", "卷与循环-Skill.md", "卷与循环 Skill"],
      ["chapter_write", "小说正文-Skill.md", "小说正文 Skill"],
    ];
    for (const [step, fileName, expectedTitle] of expected) {
      const protocol = await getStepSkillProtocol(step, REAL_SKILLS_ROOT);
      expect(protocol.skillId).toBe(`system-${step}`);
      expect(protocol.name).toBe(expectedTitle);
      expect(protocol.objective.length).toBeGreaterThan(20);
      expect(protocol.mustInclude.length).toBeGreaterThan(0);
      expect(protocol.rules.length).toBeGreaterThan(0);
      expect(protocol.outputFormat.length).toBeGreaterThan(0);
      expect(protocol.qualityChecks.length).toBeGreaterThan(0);
      expect(protocol.sourcePath.endsWith(fileName)).toBe(true);
      expect(renderSkill(protocol)).toBe(protocol.markdown);
      const summary = summarizeSkill(protocol);
      expect(summary.id).toBe(protocol.skillId);
      expect(summary.file_path).toBe(protocol.sourcePath);
    }
  });

  it("orders the six steps by AUTHOR_STEP_ORDER", () => {
    expect(STEP_SKILL_ORDER).toEqual([
      "worldview",
      "title_synopsis",
      "outline",
      "character",
      "chapter_plan",
      "chapter_write",
    ]);
  });

  it("loads the orchestration skill runtime summary", () => {
    const summary = getOrchestrationSkill(REAL_SKILLS_ROOT);
    expect(summary.length).toBeGreaterThan(20);
    expect(summary).not.toContain("#");
  });
});

describe("frontmatter validation", () => {
  it("rejects missing frontmatter", async () => {
    const path = join(tempRoot, "世界观设定-Skill.md");
    writeFileSync(path, "# 无 frontmatter\n\n## 目标\n\n- x\n", "utf8");
    await expect(getStepSkillProtocol("worldview", tempRoot)).rejects.toThrowError(
      `Skill 缺少 YAML frontmatter: ${path}`,
    );
  });

  it("rejects unclosed frontmatter", async () => {
    const path = join(tempRoot, "世界观设定-Skill.md");
    writeFileSync(path, "---\nname: worldbuilding\n", "utf8");
    await expect(getStepSkillProtocol("worldview", tempRoot)).rejects.toThrowError(
      `Skill frontmatter 未闭合: ${path}`,
    );
  });

  it("rejects malformed frontmatter lines", async () => {
    // frontmatter 改用真 YAML 解析（技能库落盘的多行列表格式旧解析器读不了）。
    // 无冒号的一行在 YAML 里是标量而非键值对象，照样拒绝。
    const path = join(tempRoot, "世界观设定-Skill.md");
    writeFileSync(path, `---\nname worldbuilding\n---\n\n${VALID_BODY}`, "utf8");
    await expect(getStepSkillProtocol("worldview", tempRoot)).rejects.toThrowError(
      `Skill frontmatter 必须是键值对象: ${path}`,
    );
  });

  it("accepts YAML list frontmatter（技能库落盘格式）", async () => {
    // 旧的逐行解析器见到 `  - 世界观设定` 直接抛「行格式错误」——
    // 而这正是 .skoob/skills/<id>/SKILL.md 的格式，导致它根本没法被装配层读取。
    const path = validStepFile();
    writeFileSync(
      path,
      `---\nname: worldbuilding\ndescription: x\ntriggers:\n  - 世界观设定\n  - worldview\n---\n\n${VALID_BODY}`,
      "utf8",
    );
    await expect(getStepSkillProtocol("worldview", tempRoot)).resolves.toBeDefined();
  });

  it("requires name and description", async () => {
    const path = validStepFile();
    writeFileSync(path, `---\nname: worldbuilding\n---\n\n${VALID_BODY}`, "utf8");
    await expect(getStepSkillProtocol("worldview", tempRoot)).rejects.toThrowError(
      `Skill frontmatter 必须包含 name 和 description: ${path}`,
    );
  });

  it("rejects wrong skill name", async () => {
    const path = validStepFile();
    writeFileSync(path, `---\nname: wrong-name\ndescription: x\n---\n\n${VALID_BODY}`, "utf8");
    // 认领标识三选一（name / canonical_step / toolHints）全不命中 → 不认领。
    await expect(getStepSkillProtocol("worldview", tempRoot)).rejects.toThrowError(
      /未声明属于步骤 worldview/,
    );
  });

  it("rejects wrong kind", async () => {
    const path = validStepFile();
    writeFileSync(path, "---\nname: worldbuilding\ndescription: x\nkind: supplement\nruntime: required\n---\n\n" + VALID_BODY, "utf8");
    await expect(getStepSkillProtocol("worldview", tempRoot)).rejects.toThrowError(
      `Skill kind 只能是 step: ${path}`,
    );
  });

  it("rejects wrong runtime", async () => {
    const path = validStepFile();
    writeFileSync(path, "---\nname: worldbuilding\ndescription: x\nkind: step\nruntime: optional\n---\n\n" + VALID_BODY, "utf8");
    await expect(getStepSkillProtocol("worldview", tempRoot)).rejects.toThrowError(
      `Skill runtime 只能是 required: ${path}`,
    );
  });

  it("kind/runtime 缺省时不拦 —— 技能库件靠 canonical_step 认领", async () => {
    const path = validStepFile();
    writeFileSync(
      path,
      `---\nid: creation-worldview\nname: 世界观设定\ndescription: x\ntoolHints:\n  - canonical_step:worldview\n---\n\n${VALID_BODY}`,
      "utf8",
    );
    await expect(getStepSkillProtocol("worldview", tempRoot)).resolves.toBeDefined();
  });

  it("rejects missing section", async () => {
    const path = validStepFile();
    const bodyWithoutQuality = VALID_BODY.replace(/\n## 质量验收\n\n- [^\n]+\n?$/, "");
    writeFileSync(path, `---\n${frontmatterLines(VALID_FRONTMATTER)}\n---\n\n${bodyWithoutQuality}`, "utf8");
    await expect(getStepSkillProtocol("worldview", tempRoot)).rejects.toThrowError(
      `Skill 缺少或清空了「质量验收」章节: ${path}`,
    );
  });

  it("rejects sections that are not markdown lists", async () => {
    const path = validStepFile();
    const body = VALID_BODY.replace("## 执行规范\n\n- 规则必须一致", "## 执行规范\n\n规则必须一致");
    writeFileSync(path, `---\n${frontmatterLines(VALID_FRONTMATTER)}\n---\n\n${body}`, "utf8");
    await expect(getStepSkillProtocol("worldview", tempRoot)).rejects.toThrowError(
      `Skill 的规范章节必须使用 Markdown 列表: ${path}`,
    );
  });

  it("rejects missing top-level title", async () => {
    const path = validStepFile();
    const body = VALID_BODY.replace("# 世界观设定 Skill\n\n", "");
    writeFileSync(path, `---\n${frontmatterLines(VALID_FRONTMATTER)}\n---\n\n${body}`, "utf8");
    await expect(getStepSkillProtocol("worldview", tempRoot)).rejects.toThrowError(
      `Skill 缺少一级标题: ${path}`,
    );
  });

  it("rejects missing skill file", async () => {
    await expect(getStepSkillProtocol("worldview", tempRoot)).rejects.toThrowError(
      `No Skill file for creation step worldview: ${join(tempRoot, "世界观设定-Skill.md")}`,
    );
  });

  it("rejects unmapped steps", async () => {
    await expect(getStepSkillProtocol("mode_select" as CreationStep, tempRoot)).rejects.toThrowError(
      "No Skill file mapping for creation step: mode_select",
    );
  });
});

describe("orchestration skill validation", () => {
  it("rejects missing orchestration file", () => {
    expect(() => getOrchestrationSkill(tempRoot)).toThrowError(
      `缺少小说编排总纲 Skill: ${join(tempRoot, "小说编排总纲-Skill.md")}`,
    );
  });

  it("rejects wrong orchestration name", () => {
    const path = writeSkill(
      "小说编排总纲-Skill.md",
      { name: "wrong", kind: "orchestration", runtime: "required" },
      "# 总纲\n\n## 运行时摘要\n\n- 摘要\n",
    );
    expect(() => getOrchestrationSkill(tempRoot)).toThrowError(`编排总纲 Skill name 错误: ${path}`);
  });

  it("rejects wrong orchestration kind", () => {
    const path = writeSkill(
      "小说编排总纲-Skill.md",
      { name: "novel-orchestration", kind: "step", runtime: "required" },
      "# 总纲\n\n## 运行时摘要\n\n- 摘要\n",
    );
    expect(() => getOrchestrationSkill(tempRoot)).toThrowError(
      `编排总纲 Skill 必须标记 kind=orchestration/runtime=required: ${path}`,
    );
  });

  it("rejects missing runtime summary", () => {
    const path = writeSkill(
      "小说编排总纲-Skill.md",
      { name: "novel-orchestration", kind: "orchestration", runtime: "required" },
      "# 总纲\n",
    );
    expect(() => getOrchestrationSkill(tempRoot)).toThrowError(
      `编排总纲 Skill 缺少「运行时摘要」章节: ${path}`,
    );
  });
});

describe("二创 mode skills", () => {
  it("resolves every mode skill by its frontmatter id", () => {
    const modes: Record<string, string> = {
      "sequel-policy": "A 模式：续作",
      "remold-policy": "B 模式：魔改",
      "mixed-policy": "C 模式：多源融合",
      "fresh-policy": "D 模式：原创",
      "fanfic-policy": "E 模式：同人",
    };
    for (const [id, marker] of Object.entries(modes)) {
      const md = getModeSkill(id);
      expect(md, id).toContain(marker);
    }
  });

  it("uses decomposed high-level reference data by default and reads prose or characters only as needed", () => {
    for (const id of ["sequel-policy", "remold-policy", "mixed-policy", "fanfic-policy"]) {
      const policy = getModeSkill(id);
      expect(policy, id).toContain("逆向大纲");
      expect(policy, id).toMatch(/不自动.*全书正文/u);
    }
  });

  it("keeps fanfic canon branching distinct from a sequel's continued mainline", () => {
    expect(getModeSkill("fanfic-policy")).toContain("分歧点以前的选定正史事实保持不变");
    expect(getModeSkill("fanfic-policy")).toContain("不代表官方正史");
    expect(getModeSkill("fanfic-policy")).toContain("不要求承接或推进原作终局");
    expect(getModeSkill("sequel-policy")).toContain("继续推进原作主线");
  });

  it("returns empty for an unknown mode id", () => {
    expect(getModeSkill("nope-policy")).toBe("");
  });

  it("classifies the added E mode as a mode Skill, separate from supplements", () => {
    expect(listSkillFiles().find((file) => file.fileName === "E-同人模式-Skill.md")).toMatchObject({
      kind: "mode",
      fileName: "E-同人模式-Skill.md",
    });
  });

  it("keeps the intent card's sequel, fanfic, remold, mixed, and original choices distinct", () => {
    const intentCard = readFileSync(join(REAL_SKILLS_ROOT, "小说意图卡-Skill.md"), "utf8");
    expect(intentCard).toContain("| E 同人 | fanfic-policy |");
    expect(intentCard).toContain("同人是正史中的支线分歧，与续作分开");
    expect(intentCard).toContain("分歧时间点");
    expect(intentCard).toContain("开篇写法");
    expect(intentCard).toContain("母本资料按需取用");
  });
});
