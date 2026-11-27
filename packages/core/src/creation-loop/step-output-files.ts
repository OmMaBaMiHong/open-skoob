/**
 * 步骤产出文件 ↔ 创作步骤 的唯一映射（2026-10-04）。
 *
 * 聊天侧的 write_truth_file 工具说明里曾写着「Prefer outline/story_frame.md」，
 * 智能体于是用它直接改设定文件——工作台展示的是步骤产出快照，用户永远看不到
 * 改动（2026-10-04《幕后》世界观事故）。对齐意图卡的单稿制：已产出步骤的修改
 * 只有一条路——novel_pipeline_regenerate 重跑该步，新产出落库即覆盖，旧稿作废。
 *
 * 这张表是「文件属于哪一步」的唯一事实源：写守卫用它拦截，工具说明与系统
 * 提示词与它保持同一口径。角色卡（roles/）、current_focus、author_intent 等
 * 非步骤产出文件不在表内，聊天直改依然合法。
 */

export interface StepOutputFileStep {
  readonly id: string;
  readonly type: string;
  readonly status?: string;
}

interface FileStepRule {
  readonly pattern: RegExp;
  readonly stepType: "worldview" | "title_synopsis" | "outline" | "chapter_plan" | "chapter_write";
  readonly label: string;
}

/** 产出文件（书内相对路径）→ 步骤类型。顺序即匹配优先级。 */
const FILE_STEP_RULES: ReadonlyArray<FileStepRule> = [
  { pattern: /^outline\/story_frame\.md$/u, stepType: "worldview", label: "世界观" },
  { pattern: /^book_rules\.md$/u, stepType: "worldview", label: "世界观" },
  { pattern: /^story_bible\.md$/u, stepType: "worldview", label: "世界观" },
  { pattern: /^character_matrix\.md$/u, stepType: "worldview", label: "世界观" },
  { pattern: /^synopsis\.md$/u, stepType: "title_synopsis", label: "书名简介" },
  { pattern: /^outline\/volume_map\.md$/u, stepType: "outline", label: "大纲" },
  { pattern: /^outline\/outline_index\.json$/u, stepType: "outline", label: "大纲" },
  { pattern: /^pending_hooks\.md$/u, stepType: "outline", label: "大纲" },
  { pattern: /^outline\/cycle_plan\.md$/u, stepType: "chapter_plan", label: "卷与循环" },
  { pattern: /^chapters\/(\d{4})/u, stepType: "chapter_write", label: "正文" },
];

/** 该文件是哪类步骤的产出；非步骤产出文件返回 null（聊天直改合法）。 */
export function stepTypeOwningFile(fileName: string): FileStepRule | null {
  const normalized = fileName.replace(/^\/+/u, "");
  return FILE_STEP_RULES.find((rule) => rule.pattern.test(normalized)) ?? null;
}

/**
 * 文件当前归属的具体步骤。同类型取计划里靠后的（渐进编排只保留当前段），
 * 已作废（stale）的不算——作废步骤的产出按「旧稿删除」对待，重跑会生成新的。
 */
export function stepOwningOutputFile(steps: ReadonlyArray<StepOutputFileStep>, fileName: string): StepOutputFileStep | null {
  const rule = stepTypeOwningFile(fileName);
  if (!rule) return null;
  const normalized = fileName.replace(/^\/+/u, "");
  const chapterNo = rule.pattern.exec(normalized)?.[1];
  const candidates = steps.filter((step) => {
    if (step.type !== rule.stepType) return false;
    if (step.status === "stale" || step.status === "cancelled") return false;
    if (rule.stepType === "chapter_write" && chapterNo) {
      return step.id === `chapter_write-${Number(chapterNo)}`;
    }
    return true;
  });
  return candidates.at(-1) ?? null;
}

/** 命中步骤产出文件时返回给模型的拦截文案（指回 novel_pipeline_regenerate）；可写返回 null。 */
export function stepOutputWriteDenial(steps: ReadonlyArray<StepOutputFileStep>, fileName: string): string | null {
  const step = stepOwningOutputFile(steps, fileName);
  if (!step) return null;
  const rule = stepTypeOwningFile(fileName)!;
  return [
    `「${fileName.replace(/^\/+/u, "")}」是任务流步骤 ${step.id}（${rule.label}）的产出文件，不能用 write_truth_file 直接改——`,
    "工作台展示的是步骤产出，改文件用户看不到。修改它的唯一方式：",
    `novel_pipeline_regenerate(stepId="${step.id}", feedback=用户的完整修改要求)。`,
    "重跑后新产出自动覆盖旧稿，旧稿作废删除；设定类步骤会一并作废后面的产出，确认后按流程重新生成。",
  ].join("\n");
}

/**
 * 聊天写守卫：宿主（studio）启动时注册一次，write_truth_file 工具执行前调用。
 * 用全局注册而非逐会话注入——拆书/子智能体等所有会话装配点共用同一道闸，
 * 与 setBookPersistence 同一模式。
 */
type TruthFileWriteGuard = (bookId: string, fileName: string) => Promise<void>;
let truthFileWriteGuard: TruthFileWriteGuard | null = null;

export function setTruthFileWriteGuard(fn: TruthFileWriteGuard | null): void {
  truthFileWriteGuard = fn;
}

export async function assertTruthFileWritable(bookId: string | null, fileName: string): Promise<void> {
  if (!bookId || !truthFileWriteGuard) return;
  await truthFileWriteGuard(bookId, fileName);
}
