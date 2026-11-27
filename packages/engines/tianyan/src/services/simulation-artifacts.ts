import { tryParseModelJson } from "@skoob/core";
/**
 * 仿真产物提取(伏笔/推演路径)——仿真收尾时从发言摘要用 LLM 提炼,
 * merge 进书级 trajectory.json(foreshadows/outline_paths 字段)。
 * 消费端(readTianyanTrajectoryInput → renderTianyanContext)已现成:
 * 大纲/卷纲/正文 prompt 自动拿到「伏笔」「推演路径」参考块。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LlmGateway } from "./llm/gateway.js";

/** 伏笔快照(与 round-analyzer ForeshadowSnapshot 同构)。 */
export interface ExtractedForeshadow {
  readonly id: string;
  readonly foreshadow_text: string;
  readonly set_round: number;
  readonly payoff_round: number | null;
  readonly status: "planted" | "progressing" | "paid_off" | "overdue";
}

/** 推演路径(与 outline-engine HarvestPath 同构的轻量版)。 */
export interface ExtractedOutlinePath {
  readonly id: string;
  readonly eventIds: string[];
  readonly summary: string;
  readonly projectedChanges: {
    readonly changes: ReadonlyArray<string>;
    readonly affected_factions: ReadonlyArray<string>;
  };
  readonly risks: string[];
}

/**
 * 从仿真发言摘要提取伏笔候选(未解决的悬念/铺垫/因果钩子)。
 * 返回 [] 表示无伏笔(不阻塞主流程)。
 */
export async function extractForeshadows(
  gateway: LlmGateway,
  speaking: ReadonlyArray<{ agent: string; content: string }>,
  round: number,
  /** 统一仿真精华（core digestSimulation）：给了就基于全量提炼结果，而不是只看前几条发言。 */
  essence?: string,
): Promise<ExtractedForeshadow[]> {
  if (speaking.length === 0 && !essence?.trim()) return [];
  const digest = essence?.trim() || speaking.slice(0, 24).map((s) => `- ${s.agent}: ${s.content.slice(0, 80)}`).join("\n");
  const prompt = [
    "你是一部小说推演的伏笔识别器。从以下智能体推演发言中,找出可以成为小说伏笔的线索:",
    "- 未解决的悬念/铺垫(后续可回收的情节钩子)",
    "- 隐晦的因果关联(某事暗示了另一事的起因)",
    "- 势力/人物埋下的伏线(承诺、威胁、秘密、异象)",
    "",
    "规则:最多 5 条;每条一句话,必须具体(不写「有伏笔」这种空话);没有可提炼的就返回空数组。",
    "只返回 JSON 数组,每项:{foreshadow_text, status},status 只用 planted。",
    "",
    `推演轮次: ${round}`,
    essence?.trim() ? "推演精华:" : "发言:",
    digest,
  ].join("\n");
  try {
    const text = await gateway.chat(prompt);
    if (!text?.trim()) return [];
    const parsed = (tryParseModelJson(text) ?? []) as ReadonlyArray<{
      foreshadow_text?: unknown;
    }>;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((f) => typeof f?.foreshadow_text === "string" && f.foreshadow_text.trim())
      .map((f, index) => ({
        id: `fs-${Date.now()}-${index}`,
        foreshadow_text: String(f.foreshadow_text).trim(),
        set_round: round,
        payoff_round: null,
        status: "planted",
      }));
  } catch (error) {
    console.warn(`[tianyan] foreshadow extraction skipped: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/**
 * 从仿真发言摘要归纳推演路径(剧情可以往哪走——非正史候选)。
 * 返回 [] 表示无路径(不阻塞主流程)。
 */
export async function harvestOutlinePaths(
  gateway: LlmGateway,
  speaking: ReadonlyArray<{ agent: string; content: string }>,
  essence?: string,
): Promise<ExtractedOutlinePath[]> {
  if (speaking.length === 0 && !essence?.trim()) return [];
  const digest = essence?.trim() || speaking.slice(0, 24).map((s) => `- ${s.agent}: ${s.content.slice(0, 80)}`).join("\n");
  const prompt = [
    "你是一部小说推演的剧情路径收割器。根据智能体推演发言中体现的冲突/事件/势力动向,",
    "归纳 3-5 条「剧情可能发展的路径」(非正史候选,供大纲/正文参考):",
    "",
    "规则:每条路径一句话总结 + 2-3 个风险点;必须基于发言内容(不凭空编造);没有就返回空数组。",
    "只返回 JSON 数组,每项:{summary, risks:[string]}。",
    "",
    essence?.trim() ? "推演精华:" : "发言:",
    digest,
  ].join("\n");
  try {
    const text = await gateway.chat(prompt);
    if (!text?.trim()) return [];
    const parsed = (tryParseModelJson(text) ?? []) as ReadonlyArray<{
      summary?: unknown;
      risks?: unknown;
    }>;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p) => typeof p?.summary === "string" && p.summary.trim())
      .map((p, index) => ({
        id: `harvest-path-${Date.now()}-${index}`,
        eventIds: [],
        summary: String(p.summary).trim(),
        projectedChanges: { changes: [], affected_factions: [] },
        risks: Array.isArray(p.risks) ? p.risks.map(String).filter(Boolean) : [],
      }));
  } catch (error) {
    console.warn(`[tianyan] outline path harvest skipped: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/**
 * 把提取产物 merge 进书级 trajectory.json(foreshadows/outline_paths 字段)。
 * 消费端 readTianyanTrajectoryInput 读的就是这个文件——merge 后大纲/卷纲/正文自动可见。
 */
export function mergeArtifactsIntoTrajectory(
  bookSimDir: string,
  artifacts: {
    readonly foreshadows?: ReadonlyArray<ExtractedForeshadow>;
    readonly outlinePaths?: ReadonlyArray<ExtractedOutlinePath>;
  },
): void {
  const trajectoryPath = join(bookSimDir, "trajectory.json");
  if (!existsSync(trajectoryPath)) return;
  try {
    const data = JSON.parse(readFileSync(trajectoryPath, "utf-8")) as Record<string, unknown>;
    if (artifacts.foreshadows && artifacts.foreshadows.length > 0) {
      const existing = Array.isArray(data.foreshadows) ? data.foreshadows as ReadonlyArray<Record<string, unknown>> : [];
      const seen = new Set(existing.map((f) => String(f.foreshadow_text ?? "")));
      data.foreshadows = [
        ...existing,
        ...artifacts.foreshadows.filter((f) => !seen.has(f.foreshadow_text)),
      ];
    }
    if (artifacts.outlinePaths && artifacts.outlinePaths.length > 0) {
      const existing = Array.isArray(data.outline_paths) ? data.outline_paths as ReadonlyArray<Record<string, unknown>> : [];
      const seen = new Set(existing.map((p) => String(p.summary ?? "")));
      data.outline_paths = [
        ...existing,
        ...artifacts.outlinePaths.filter((p) => !seen.has(p.summary)),
      ];
    }
    writeFileSync(trajectoryPath, JSON.stringify(data, null, 2), "utf-8");
  } catch (error) {
    console.warn(`[tianyan] trajectory artifact merge skipped: ${error instanceof Error ? error.message : String(error)}`);
  }
}
