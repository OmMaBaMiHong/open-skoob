/**
 * 步骤 Skill 加载器 —— 提示词当资产管理的共享底座。
 *
 * 仓库里已经有三套提示词-as-文档机制（写书七步的 skill-assembly、
 * 拆书的 deconstruction-skills、能力 skill 注册表）。这里把「拆书那套」的
 * 机制抽成通用底座，**不再允许出现第四套**：以后任何一组步骤提示词
 * （拆书十步、写书 agent 们、将来别的引擎）都用这一个加载器配一份文件表，
 * 差异只在配置，不在机制。
 *
 * 机制四件套（与拆书侧完全一致，行为经其既有测试背书）：
 *   1. 覆盖：当前用户订阅的 `<prefix>-<step>` 技能（库里）> 包内内置。
 *      原来是扫 `.skoob/skills` 与 `~/.skoob/skills` 两处磁盘目录——那是全局的，
 *      机器上放一份文件所有人的提示词一起被换掉。
 *   2. 三章结构校验（职责/规范/输出）——缺了职责模型不知道自己是谁，
 *      缺了输出就自由发挥
 *   3. 热加载：每次渲染即时读盘，人工改 MD 下一次调用立即生效
 *   4. 占位符注入：`{{KEY}}` 无注入值即抛——原样发给模型没人会发现
 *
 * 覆盖件坏了记诊断回落内置；内置件坏了抛（构建事故，没有再往下落的地方）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface StepSkillDiagnostic {
  readonly step: string;
  readonly source: string;
  readonly problem: string;
}

export interface StepSkillLoadOptions {
  /**
   * 按技能 id 取用户的覆盖正文，取不到返回 undefined 回落内置。
   *
   * 渲染是同步的（提示词拼装在热路径上），所以覆盖内容由**宿主**先按当前用户
   * 从库里取好再传进来，加载器本身不碰存储。
   */
  readonly override?: (skillId: string) => string | undefined;
  readonly onDiagnostic?: (diagnostic: StepSkillDiagnostic) => void;
}

export interface StepSkillRenderOptions extends StepSkillLoadOptions {
  readonly inject?: Readonly<Record<string, string>>;
}

export interface StepSkillLoader<Step extends string> {
  readonly steps: ReadonlyArray<Step>;
  load(step: Step, options?: StepSkillLoadOptions): string;
  render(step: Step, options?: StepSkillRenderOptions): string;
  /** Render an already loaded/validated body without parsing frontmatter again. */
  renderBody(step: Step, body: string, options?: Pick<StepSkillRenderOptions, "inject">): string;
}

const DEFAULT_SECTIONS = ["## 职责", "## 规范", "## 输出"] as const;

export function createStepSkillLoader<Step extends string>(config: {
  /** 内置 MD 所在目录（绝对路径，调用方用 fileURLToPath 定位自己的 skills/）。 */
  readonly builtinRoot: string;
  /** step → 内置文件名。 */
  readonly files: Readonly<Record<Step, string>>;
  /** 覆盖目录前缀：`.skoob/skills/<prefix>-<step>/SKILL.md`。 */
  readonly overridePrefix: string;
  /** 报错里的人话名（如「拆书」「写书编辑」）。 */
  readonly label: string;
  /** 结构校验章节，默认 职责/规范/输出。 */
  readonly requiredSections?: ReadonlyArray<string>;
}): StepSkillLoader<Step> {
  const sections = config.requiredSections ?? DEFAULT_SECTIONS;

  const validate = (body: string): string | null => {
    for (const section of sections) {
      if (!body.includes(section)) return `缺少必需章节 ${section}`;
    }
    return null;
  };

  const stripFrontmatter = (raw: string): string => {
    const match = raw.match(/^---\n[\s\S]*?\n---\n/u);
    return match ? raw.slice(match[0].length) : raw;
  };

  /** 覆盖件正文（由宿主按当前用户从库里取，见 setStepSkillOverride）。 */
  const load = (step: Step, options?: StepSkillLoadOptions): string => {
    const override = options?.override?.(`${config.overridePrefix}-${step}`);
    if (override !== undefined) {
      const body = stripFrontmatter(override);
      const problem = validate(body);
      if (!problem) return body;
      options?.onDiagnostic?.({ step, source: `db:${config.overridePrefix}-${step}`, problem });
    }
    const builtin = join(config.builtinRoot, config.files[step]);
    const body = stripFrontmatter(readFileSync(builtin, "utf-8"));
    const problem = validate(body);
    if (problem) {
      throw new Error(`内置${config.label} Skill ${config.files[step]} 结构不合法：${problem}`);
    }
    return body;
  };

  const renderBody = (step: Step, body: string, options?: Pick<StepSkillRenderOptions, "inject">): string =>
    body.replace(/\{\{([A-Z_]+)\}\}/gu, (_whole, key: string) => {
      const value = options?.inject?.[key];
      if (value === undefined) {
        throw new Error(`${config.label} Skill「${step}」的占位符 {{${key}}} 没有注入值`);
      }
      return value;
    }).trim();

  return {
    steps: Object.keys(config.files) as Step[],
    load,
    render: (step, options) => renderBody(step, load(step, options), options),
    renderBody,
  };
}
