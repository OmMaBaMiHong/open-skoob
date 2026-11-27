/**
 * 题材策略包 —— 「模板 + 策略」架构的加载层。
 *
 * 每个策略包是 skills/strategies/<pack>/ 下的一个题材目录，内容固定四件：
 * 对话策略 / 句式模式（写正文时注入 writer）、目标推进节拍（章纲细化时注入）、
 * 仿真话术（天衍舆情智能体投影时注入）。加载复用 step-skill-loader
 * （热加载 / 用户覆盖 / 三章结构校验），不另造第四套提示词机制。
 *
 * 加包 = 建目录 + 填内容 + FILES 与 GENRE_PACK_MAP 各加几行，零架构改动。
 *
 * 注入是**流派基线内置**：书命中映射表就自动带上，用户无需挂载；
 * 召唤「军师」智能体、手动换包是后置增强，不改变这条基线。
 *
 * 存储演进（平台化预留，零架构改动）：
 * - Phase 1（当前）：Git 内置文件随发版走，所有节点同一份出厂默认。
 * - Phase 2（平台化运营）：内容搬 PG asset_content（复用迁移 031 的 skill 入库
 *   模式），后台可编辑、流派映射可配置；load 的 override 通道天然支持
 *   「用户/运营库内版本 > 包内内置」，本文件无需改动。
 * - Phase 3（军师智能体）：需要「按问题检索」的对话场景时，知识切块向量化
 *   走 load_skill/RAG；基线注入是全文拼装，不依赖向量。
 * 不选对象存储：几十 KB 的提示词文本，PG 的版本/事务/packageHash 更合适，
 * 且与既有 skill 资产先例一致。
 *
 * 首包 romance 转译自 goutoujunshi（MIT，见 creation-loop/skills/THIRD_PARTY_LICENSE），
 * 转译正文不带来源信息。
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createStepSkillLoader, type StepSkillLoadOptions } from "../skills/step-skill-loader.js";

export type StrategySection = "romance-dialogue" | "romance-phrasing" | "romance-pacing" | "romance-simulation";
export type StrategyPackId = "romance";

const LOADER = createStepSkillLoader<StrategySection>({
  builtinRoot: join(dirname(fileURLToPath(import.meta.url)), "skills/strategies"),
  overridePrefix: "strategy",
  label: "题材策略包",
  files: {
    "romance-dialogue": "romance/对话策略.md",
    "romance-phrasing": "romance/句式模式.md",
    "romance-pacing": "romance/目标推进节拍.md",
    "romance-simulation": "romance/仿真话术.md",
  },
});

/** 流派 slug → 策略包。扩流派/加包只动这张表。 */
const GENRE_PACK_MAP: Readonly<Record<string, StrategyPackId>> = {
  "romance-sweet": "romance",
  "romance-palace": "romance",
  "romantasy": "romance",
};

/** 书的流派命中哪个策略包；没命中返回 null（不注入，零开销）。 */
export function packForGenre(genreId: string | undefined | null): StrategyPackId | null {
  const slug = (genreId ?? "").trim();
  if (!slug) return null;
  return GENRE_PACK_MAP[slug] ?? null;
}

function loadSection(section: StrategySection, options?: StepSkillLoadOptions): string {
  return LOADER.render(section, options);
}

/**
 * 写正文用的策略块（对话策略 + 句式模式）。仅中文书；英文书返回空串。
 * 策略包内容是中文写作知识，英文正文注入无益，直接省略。
 */
export function proseStrategyGuidance(
  genreId: string | undefined | null,
  language: "zh" | "en" | undefined,
  options?: StepSkillLoadOptions,
): string {
  if (language === "en") return "";
  if (!packForGenre(genreId)) return "";
  return [
    "# 本书题材策略（按流派自动装填，写对话与情感戏时执行）",
    "",
    loadSection("romance-dialogue", options),
    "",
    loadSection("romance-phrasing", options),
  ].join("\n");
}

/** 章纲细化用的策略块（目标推进节拍）。 */
export function pacingStrategyGuidance(genreId: string | undefined | null, options?: StepSkillLoadOptions): string {
  if (!packForGenre(genreId)) return "";
  return [
    "# 本书题材推进节拍（设计本章事件与场景顺序时执行）",
    "",
    loadSection("romance-pacing", options),
  ].join("\n");
}

/** 仿真舆情智能体用的题材话术（追加到 persona 之后）。 */
export function simulationDialogueGuidance(genreId: string | undefined | null, options?: StepSkillLoadOptions): string {
  if (!packForGenre(genreId)) return "";
  return loadSection("romance-simulation", options);
}
