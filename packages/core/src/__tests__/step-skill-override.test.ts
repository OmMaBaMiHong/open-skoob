/**
 * 步骤 Skill 可插拔：用户能用自己的世界观 / 大纲写法替换内置的。
 *
 * 审计发现（2026-08-29）：七步编排的 `getStepSkillProtocol(step)` 六个调用点都
 * 不传目录，硬读**包内** `creation-loop/skills/`，用户改的东西对编排毫无影响。
 * 这些测试锁住修好后的语义：覆盖生效、校验一致、坏覆盖不拖垮流程。
 *
 * 覆盖件的来源已从磁盘目录换成**当前用户订阅的技能**（asset_content）：
 * 扫 `.skoob/skills` / `~/.skoob/skills` / `SKOOB_SKILL_DIRS` 是全局的，
 * 机器上放一份文件所有人的写法一起被换掉，做平台不能这么来。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  getStepSkillProtocol,
  stepSkillCandidates,
  drainStepSkillDiagnostics,
} from "../creation-loop/skill-assembly.js";

// These cases exercise user Skill overrides with no platform catalog configured.
vi.mock("../creation-loop/prompt-library.js", () => ({ resolveStepPrompt: vi.fn().mockResolvedValue(null) }));

/** 当前用户订阅的技能：id → SKILL.md 正文。 */
const subscribed = new Map<string, string>();
let userId: string | null = "u1";

vi.mock("../llm/credential-port.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../llm/credential-port.js")>();
  return { ...actual, currentUserId: () => userId };
});
vi.mock("../db/capability-store.js", () => ({
  listSubscribed: async () => [...subscribed.keys()].map((id) => ({ id, assetId: `asset:${id}` })),
  readCapabilityFiles: async (assetId: string) => {
    const id = assetId.replace(/^asset:/u, "");
    const content = subscribed.get(id);
    return content ? [{ path: "SKILL.md", content }] : [];
  },
}));

/** 合规的世界观覆盖件：name 必须与内置一致（同一步的标识），五章齐全。 */
function validOverride(objective: string): string {
  return `---
name: worldbuilding
description: 用户自定义的世界观 Skill。
kind: step
runtime: required
canonical_step: worldview
---

# 我的世界观 Skill

## 目标
${objective}

## 必含信息
- 世界铁律
- 力量体系

## 执行规范
- 先定铁律再写设定

## 输出格式
- Markdown 分节

## 质量验收
- 铁律不自相矛盾
`;
}

function subscribe(content: string, id = "creation-worldview"): void {
  subscribed.set(id, content);
}

beforeEach(() => {
  subscribed.clear();
  userId = "u1";
  drainStepSkillDiagnostics();
});

describe("步骤 Skill 覆盖", () => {
  it("没有覆盖件时用内置 —— 默认行为不变", async () => {
    const p = await getStepSkillProtocol("worldview");
    expect(p.sourcePath).toContain("creation-loop");
    expect(p.objective).toBeTruthy();
  });

  /*
   * 没登录也要能拿到内置：后台工厂、构建期渲染都没有身份，
   * 这条挂了等于「没登录就写不了书」。
   */
  it("没有当前用户 → 直接用内置，不去查库", async () => {
    userId = null;
    subscribe(validOverride("不该被用到"));
    expect((await getStepSkillProtocol("worldview")).sourcePath).toContain("creation-loop");
  });

  it("订阅了合规覆盖件 → 编排真的用它，不是仍读内置", async () => {
    subscribe(validOverride("我的世界观目标"));
    const p = await getStepSkillProtocol("worldview");
    expect(p.sourcePath).toBe("db:creation-worldview");
    expect(p.objective).toBe("我的世界观目标");
  });

  it("覆盖件缺章节 → 记诊断、回落内置，不让创作流程崩", async () => {
    subscribe(validOverride("x").replace(/## 质量验收\n- 铁律不自相矛盾\n/u, ""));
    const p = await getStepSkillProtocol("worldview");
    expect(p.objective).toBeTruthy();
    expect(p.sourcePath).toContain("creation-loop");
    const diags = drainStepSkillDiagnostics();
    expect(diags.map((d) => d.path)).toContain("db:creation-worldview");
    expect(diags[0]!.message).toContain("质量验收");
  });

  it("没声明属于本步的 Skill 不被认领 —— 防止把大纲 Skill 挂到世界观步", async () => {
    subscribe(validOverride("x")
      .replace("name: worldbuilding", "name: outline")
      .replace("canonical_step: worldview", "canonical_step: outline"));
    const p = await getStepSkillProtocol("worldview");
    expect(p.sourcePath).toContain("creation-loop");
    expect(drainStepSkillDiagnostics()[0]!.message).toContain("未声明属于步骤");
  });

  it("技能库格式（用户在「技能」栏编辑保存的那种）同样被认领", async () => {
    // 中文 name + toolHints 的 canonical_step。此前只认内置的英文 slug，
    // 用户改完保存永远不生效。
    subscribe(`---
id: creation-worldview
name: 世界观设定
description: 我从技能栏改过的世界观 Skill。
whenToUse: 创作长篇小说的世界观设定阶段
toolHints:
  - canonical_step:worldview
---

# 我改过的世界观

## 目标
从技能栏改的目标

## 必含信息
- 世界铁律

## 执行规范
- 先定铁律

## 输出格式
- Markdown

## 质量验收
- 不自相矛盾
`);
    const p = await getStepSkillProtocol("worldview");
    expect(p.sourcePath).toBe("db:creation-worldview");
    expect(p.objective).toBe("从技能栏改的目标");
  });

  it("只影响被覆盖的那一步，其他步仍走内置", async () => {
    subscribe(validOverride("只改世界观"));
    expect((await getStepSkillProtocol("worldview")).sourcePath).toBe("db:creation-worldview");
    expect((await getStepSkillProtocol("outline")).sourcePath).toContain("creation-loop");
  });

  it("系统生成的投影件不覆盖内置 —— 它是有损重渲染，不是用户自定义", async () => {
    /*
     * 投影件的正文经 renderSkill 重渲染，只剩五章：卷与循环 3128 → 1957 字，
     * 内置件的示例与说明段落全丢。它的用途是让技能栏能展示、菜单能勾选，
     * 不能拿去执行创作。
     */
    subscribe(validOverride("投影件的目标，不该被采用").replace("kind: step", "kind: step\ngenerated: true"));
    const p = await getStepSkillProtocol("worldview");
    expect(p.objective).not.toBe("投影件的目标，不该被采用");
    expect(p.sourcePath).toContain("creation-loop");
  });

  it("用户在技能栏改过（标记消失）→ 立刻生效", async () => {
    subscribe(validOverride("我改过的世界观目标"));
    expect((await getStepSkillProtocol("worldview")).objective).toBe("我改过的世界观目标");
  });

  it("候选只剩内置 —— 兜底永远存在，且不再扫磁盘", () => {
    const c = stepSkillCandidates("worldview");
    expect(c).toHaveLength(1);
    expect(c[0]).toContain("creation-loop");
  });

  it("显式传 skillsRoot 时不走覆盖查找（构建/测试用法不受影响）", async () => {
    subscribe(validOverride("不该被用到"));
    const builtinRoot = stepSkillCandidates("worldview")[0]!.replace(/[/\\][^/\\]+$/u, "");
    expect((await getStepSkillProtocol("worldview", builtinRoot)).objective).not.toBe("不该被用到");
  });
});
