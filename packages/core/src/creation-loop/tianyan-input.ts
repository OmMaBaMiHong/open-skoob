/**
 * 天衍推演结果输入源(Phase 3 Task 7 附录 C 契约)。
 *
 * 天衍 trajectory 产物落盘在 sim 目录:
 * - trajectory.json(outline_paths/foreshadows/character_trajectories/director_events)
 * - outline_paths.json + skeleton_index.json(大纲推演 artifact)
 * - cycle_plan.json(plot-loop 循环卷产物,chapter_plan 步骤专用)
 *
 * 本模块把产物读成结构化输入,并渲染成注入 prompt 的上下文块,
 * 供 creation-loop 的 outline/character/chapter_plan 步骤消费。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface TianyanTrajectoryInput {
  readonly outlinePaths: ReadonlyArray<{ id: string; summary: string }>;
  readonly foreshadows: ReadonlyArray<{ id: string; foreshadow_text: string; status: string }>;
  readonly characterTrajectories: Record<string, unknown>;
  readonly directorEvents: ReadonlyArray<{ id: string; event_text: string; event_type?: string }>;
  /** 暗线·私信往来(trajectory.dm_log,按平台展开——角色间不公开的密谋/交易/威胁)。 */
  readonly dmThreads: ReadonlyArray<{ sender: string; receiver: string; content: string }>;
  /** 角色行动线(trajectory.board_log 的 CLAIM 条目——各角色正在推进的剧情线)。 */
  readonly claims: ReadonlyArray<{ agent_name: string; text: string }>;
  /** 已证伪的剧情线(board_log 的 FAIL)——规划时别再往这条路上写。 */
  readonly fails?: ReadonlyArray<{ agent_name: string; text: string }>;
  /** 仿真里角色确认的世界事实(board_log 的 FACT)。 */
  readonly facts?: ReadonlyArray<{ agent_name: string; text: string }>;
}

/**
 * 循环卷产物(plot-loop CyclePlan 的规划师视角投影,结构对齐天衍 plot-loop)。
 * chapter_plan 步骤把它作为“已推演的卷与循环骨架”注入规划师。
 */
export interface TianyanCyclePlanInput {
  readonly cycle: {
    readonly title: string;
    readonly cycle_goal: string;
    readonly core_conflict: string;
    readonly start_state: string;
    readonly end_state: string;
    readonly escalations: ReadonlyArray<string>;
    readonly midpoint_reversal: string;
    readonly climax: string;
    readonly settlement: string;
    readonly next_hook: string;
  } | null;
  readonly chapters: ReadonlyArray<{
    readonly chapter_num: number;
    readonly title: string;
    readonly role_in_cycle: string;
    readonly summary: string;
    readonly core_event: string;
    readonly ending_hook: string;
  }>;
  readonly activeChapter: {
    readonly chapter_num: number;
    readonly purpose: string;
    readonly pov: string;
    readonly opening_hook: string;
    readonly five_part_arc: ReadonlyArray<{ stage: number; cause: string; action: string; consequence: string }>;
    readonly scenes: ReadonlyArray<{ beat: string; characters: string[]; location: string; outcome: string }>;
    readonly payoff: string;
    readonly state_changes: ReadonlyArray<string>;
    readonly ending_hook: string;
  } | null;
}

export const EMPTY_CYCLE_PLAN_INPUT: TianyanCyclePlanInput = {
  cycle: null,
  chapters: [],
  activeChapter: null,
};

export const EMPTY_TIANYAN_INPUT: TianyanTrajectoryInput = {
  outlinePaths: [],
  foreshadows: [],
  characterTrajectories: {},
  directorEvents: [],
  dmThreads: [],
  claims: [],
  fails: [],
  facts: [],
};

/** 解析 trajectory.dm_log(Record<platform, 行>)→ 扁平私信列表(容忍旧格式/缺失)。 */
function parseDmLog(value: unknown): TianyanTrajectoryInput["dmThreads"] {
  if (!value || typeof value !== "object") return [];
  const threads: Array<{ sender: string; receiver: string; content: string }> = [];
  for (const rows of Object.values(value as Record<string, unknown>)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const record = row as Record<string, unknown>;
      const sender = String(record.sender ?? "");
      const receiver = String(record.receiver ?? "");
      const content = String(record.content ?? "").trim();
      if (sender && receiver && content) threads.push({ sender, receiver, content });
    }
  }
  return threads;
}

/** 解析 trajectory.board_log 里某一类条目(CLAIM 行动线 / FAIL 死路 / FACT 事实)。 */
function parseBoardEntries(value: unknown, kind: "CLAIM" | "FAIL" | "FACT"): TianyanTrajectoryInput["claims"] {
  if (!Array.isArray(value)) return [];
  const claims: Array<{ agent_name: string; text: string }> = [];
  for (const row of value) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    if (String(record.kind ?? "") !== kind) continue;
    const agentName = String(record.agent_name ?? "");
    const text = String(record.text ?? "").trim();
    if (agentName && text) claims.push({ agent_name: agentName, text });
  }
  return claims;
}

/** 读取天衍 sim 目录的 trajectory 产物(文件缺失/损坏回退为空)。 */
export function readTianyanTrajectoryInput(simDir: string): TianyanTrajectoryInput {
  const trajectoryPath = join(simDir, "trajectory.json");
  if (!existsSync(trajectoryPath)) return EMPTY_TIANYAN_INPUT;
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(readFileSync(trajectoryPath, "utf-8")) as Record<string, unknown>;
  } catch {
    return EMPTY_TIANYAN_INPUT;
  }
  return {
    outlinePaths: Array.isArray(data.outline_paths)
      ? (data.outline_paths as TianyanTrajectoryInput["outlinePaths"])
      : EMPTY_TIANYAN_INPUT.outlinePaths,
    foreshadows: Array.isArray(data.foreshadows)
      ? (data.foreshadows as TianyanTrajectoryInput["foreshadows"])
      : EMPTY_TIANYAN_INPUT.foreshadows,
    characterTrajectories:
      data.character_trajectories && typeof data.character_trajectories === "object"
        ? (data.character_trajectories as Record<string, unknown>)
        : EMPTY_TIANYAN_INPUT.characterTrajectories,
    directorEvents: Array.isArray(data.director_events)
      ? (data.director_events as TianyanTrajectoryInput["directorEvents"])
      : EMPTY_TIANYAN_INPUT.directorEvents,
    dmThreads: parseDmLog(data.dm_log),
    claims: parseBoardEntries(data.board_log, "CLAIM"),
    fails: parseBoardEntries(data.board_log, "FAIL"),
    facts: parseBoardEntries(data.board_log, "FACT"),
  };
}

/** 把推演产物渲染成注入 prompt 的上下文块(非正史参考)。 */
export function renderTianyanContext(input: TianyanTrajectoryInput): string {
  const lines: string[] = ["# 天衍推演产物(供编排参考,非正史)"];
  if (input.outlinePaths.length > 0) {
    lines.push("## 大纲推演路径");
    for (const p of input.outlinePaths) {
      lines.push(`- ${p.id}: ${p.summary}`);
    }
  }
  if (input.foreshadows.length > 0) {
    lines.push("## 伏笔");
    for (const f of input.foreshadows) {
      lines.push(`- ${f.id}(${f.status}): ${f.foreshadow_text}`);
    }
  }
  if (input.directorEvents.length > 0) {
    lines.push("## 已发生剧情事件");
    for (const e of input.directorEvents) {
      lines.push(`- ${e.id}${e.event_type ? `(${e.event_type})` : ""}: ${e.event_text}`);
    }
  }
  lines.push(...undercurrentLines(input));
  return lines.join("\n");
}

/** 认知板与私信四块:行动线 / 死路 / 事实 / 暗线。书级与阶段仿真共用。 */
function undercurrentLines(input: TianyanTrajectoryInput): string[] {
  const lines: string[] = [];
  if ((input.claims ?? []).length > 0) {
    lines.push("## 角色行动线(仿真中各角色正在推进的线,可作支线素材)");
    for (const c of input.claims.slice(-8)) {
      lines.push(`- ${c.agent_name}: ${c.text}`);
    }
  }
  if ((input.fails ?? []).length > 0) {
    lines.push("## 已证伪的剧情线(仿真里试过、没有水花——规划时别再往这条路上写)");
    for (const f of (input.fails ?? []).slice(-8)) {
      lines.push(`- ${f.agent_name}: ${f.text}`);
    }
  }
  if ((input.facts ?? []).length > 0) {
    lines.push("## 仿真确认的世界事实(角色在推演中确认的情况,非正史,与正文冲突以正文为准)");
    for (const f of (input.facts ?? []).slice(-8)) {
      lines.push(`- ${f.agent_name}: ${f.text}`);
    }
  }
  if ((input.dmThreads ?? []).length > 0) {
    lines.push("## 暗线·私信往来(角色间不公开的密谋——明线帖子之外的暗场戏)");
    for (const t of input.dmThreads.slice(-12)) {
      lines.push(`- ${t.sender} → ${t.receiver}: ${t.content}`);
    }
  }
  return lines;
}

/**
 * 阶段仿真(卷前/章前/世界观后…)的认知板与私信块。
 * 阶段仿真写在各自目录,写作适配器只读书级流水线目录——这里读阶段目录的 trajectory,
 * 由阶段仿真把结果附在交给写作的摘要后面,暗线/行动线/死路才真正进得了写作链。
 */
export function renderSimulationUndercurrent(simDir: string): string {
  const lines = undercurrentLines(readTianyanTrajectoryInput(simDir));
  return lines.length ? ["# 本场推演的暗线与底账(非正史)", ...lines].join("\n") : "";
}

/**
 * 读取 sim 目录的 cycle_plan.json(plot-loop 产物;缺失/损坏回退空)。
 * 章节目录可能只生成到目标章,规划师据此消费“已推演卷纲”而非自行臆造。
 */
export function readTianyanCyclePlanInput(simDir: string): TianyanCyclePlanInput {
  const cyclePlanPath = join(simDir, "cycle_plan.json");
  if (!existsSync(cyclePlanPath)) return EMPTY_CYCLE_PLAN_INPUT;
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(readFileSync(cyclePlanPath, "utf-8")) as Record<string, unknown>;
  } catch {
    return EMPTY_CYCLE_PLAN_INPUT;
  }
  const cycleRaw = data.cycle && typeof data.cycle === "object"
    ? data.cycle as Record<string, unknown>
    : undefined;
  const chaptersRaw = Array.isArray(data.chapters)
    ? data.chapters as ReadonlyArray<Record<string, unknown>>
    : [];
  const activeRaw = data.active_chapter && typeof data.active_chapter === "object"
    ? data.active_chapter as Record<string, unknown>
    : undefined;
  const stringArray = (value: unknown): ReadonlyArray<string> =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  const stringOrEmpty = (value: unknown): string =>
    typeof value === "string" ? value : "";
  return {
    cycle: cycleRaw
      ? {
          title: stringOrEmpty(cycleRaw.title),
          cycle_goal: stringOrEmpty(cycleRaw.cycle_goal),
          core_conflict: stringOrEmpty(cycleRaw.core_conflict),
          start_state: stringOrEmpty(cycleRaw.start_state),
          end_state: stringOrEmpty(cycleRaw.end_state),
          escalations: stringArray(cycleRaw.escalations),
          midpoint_reversal: stringOrEmpty(cycleRaw.midpoint_reversal),
          climax: stringOrEmpty(cycleRaw.climax),
          settlement: stringOrEmpty(cycleRaw.settlement),
          next_hook: stringOrEmpty(cycleRaw.next_hook),
        }
      : null,
    chapters: chaptersRaw.map((entry) => ({
      chapter_num: Number.isFinite(Number(entry.chapter_num)) ? Number(entry.chapter_num) : 0,
      title: stringOrEmpty(entry.title),
      role_in_cycle: stringOrEmpty(entry.role_in_cycle),
      summary: stringOrEmpty(entry.summary),
      core_event: stringOrEmpty(entry.core_event),
      ending_hook: stringOrEmpty(entry.ending_hook),
    })),
    activeChapter: activeRaw
      ? {
          chapter_num: Number.isFinite(Number(activeRaw.chapter_num)) ? Number(activeRaw.chapter_num) : 0,
          purpose: stringOrEmpty(activeRaw.purpose),
          pov: stringOrEmpty(activeRaw.pov),
          opening_hook: stringOrEmpty(activeRaw.opening_hook),
          five_part_arc: Array.isArray(activeRaw.five_part_arc)
            ? (activeRaw.five_part_arc as ReadonlyArray<Record<string, unknown>>).map((arc) => ({
                stage: Number.isFinite(Number(arc.stage)) ? Number(arc.stage) : 0,
                cause: stringOrEmpty(arc.cause),
                action: stringOrEmpty(arc.action),
                consequence: stringOrEmpty(arc.consequence),
              }))
            : [],
          scenes: Array.isArray(activeRaw.scenes)
            ? (activeRaw.scenes as ReadonlyArray<Record<string, unknown>>).map((scene) => ({
                beat: stringOrEmpty(scene.beat),
                characters: stringArray(scene.characters),
                location: stringOrEmpty(scene.location),
                outcome: stringOrEmpty(scene.outcome),
              }))
            : [],
          payoff: stringOrEmpty(activeRaw.payoff),
          state_changes: stringArray(activeRaw.state_changes),
          ending_hook: stringOrEmpty(activeRaw.ending_hook),
        }
      : null,
  } as unknown as TianyanCyclePlanInput;
}

/** 把循环卷产物渲染成规划师上下文块(硬约束:本章目标/职责/钩子以推演为准)。 */
export function renderTianyanCyclePlanContext(input: TianyanCyclePlanInput): string {
  const lines: string[] = [
    "# 天衍循环卷推演（已推演卷纲）",
    "> 这是天衍 plot-loop 已推演确认的卷级骨架。本章规划必须遵守其中的卷目标、本章职责、章尾钩子与状态变化，不得另起一套卷纲；如与卷纲冲突，先满足推演卷纲，再向作者说明差异。",
  ];
  if (input.cycle) {
    const c = input.cycle;
    lines.push(`## 循环卷「${c.title || "(未命名)"}」`);
    if (c.cycle_goal) lines.push(`- 卷目标：${c.cycle_goal}`);
    if (c.core_conflict) lines.push(`- 核心矛盾：${c.core_conflict}`);
    if (c.start_state && c.end_state) lines.push(`- 状态跨度：${c.start_state} → ${c.end_state}`);
    if (c.escalations.length > 0) {
      lines.push("- 升级阶梯：");
      for (const e of c.escalations) lines.push(`  - ${e}`);
    }
    if (c.midpoint_reversal) lines.push(`- 中段反转：${c.midpoint_reversal}`);
    if (c.climax) lines.push(`- 高潮：${c.climax}`);
    if (c.settlement) lines.push(`- 结算：${c.settlement}`);
    if (c.next_hook) lines.push(`- 下一轮钩子：${c.next_hook}`);
  }
  if (input.activeChapter) {
    const a = input.activeChapter;
    lines.push(`## 当前章(第 ${a.chapter_num} 章)章纲`);
    if (a.purpose) lines.push(`- 本章目的：${a.purpose}`);
    if (a.pov) lines.push(`- POV：${a.pov}`);
    if (a.opening_hook) lines.push(`- 章首钩子：${a.opening_hook}`);
    if (a.five_part_arc.length > 0) {
      lines.push("- 五段因果链：");
      for (const arc of a.five_part_arc) {
        lines.push(`  - ${arc.stage}. 因：${arc.cause}；行动：${arc.action}；果：${arc.consequence}`);
      }
    }
    if (a.scenes.length > 0) {
      lines.push("- 场景序列：");
      for (const s of a.scenes) {
        lines.push(`  - ${s.beat}（${s.location}）：${s.outcome}`);
      }
    }
    if (a.payoff) lines.push(`- 核心兑现：${a.payoff}`);
    if (a.state_changes.length > 0) {
      lines.push("- 状态变化：");
      for (const s of a.state_changes) lines.push(`  - ${s}`);
    }
    if (a.ending_hook) lines.push(`- 章尾钩子：${a.ending_hook}`);
  }
  if (input.chapters.length > 0) {
    lines.push("## 章节目录(本循环卷)");
    for (const entry of input.chapters) {
      lines.push(`- 第 ${entry.chapter_num} 章《${entry.title}》(${entry.role_in_cycle})：${entry.summary}`);
    }
  }
  return lines.join("\n");
}
