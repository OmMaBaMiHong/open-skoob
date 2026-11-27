/**
 * 统一执行日志 —— 写书/拆书/仿真共用的追加式日志流。
 *
 * 原则：只搬运后端真实发出的事件，一个字都不编——没有事件就没有行，
 * 不再回落成「执行中」之类的固定话术。行只进内存（最多 200 条），
 * 不落文件，页面刷新即散。
 *
 * 消费的事件（全部已在后端广播）：
 *   thinking:start/delta/end  模型思考流（聊天会话与流水线散文调用）
 *   tool:start/end            工具调用（含中文 stages）
 *   llm:progress              模型输出进度（第 N 秒 · 已输出 M 字符）
 *   log                       后端 logger 原文（info/warn/error）
 *   creation-loop:activity    写书每章阶段消息
 *   deconstruction:activity   拆书状态机消息
 *   deconstruction:llm        拆书模型输出进度
 *   tianyan:pipeline-progress 仿真编排阶段
 */
import { CRAFT_LABELS } from "./creation-activity";
import type { AgentEvent } from "./api";

export type ExecutionLogKind = "activity" | "tool" | "llm" | "log" | "thinking";
export interface ExecutionLogLine {
  readonly id: string;
  readonly at: number;
  readonly kind: ExecutionLogKind;
  readonly label: string;
  readonly detail?: string;
  readonly level?: "info" | "warn" | "error";
  /** 思考行专用：结束后填入总秒数；正文在 text。 */
  readonly thinkSeconds?: number;
  readonly text?: string;
  /** 工具行专用：已收到 end 事件。 */
  readonly done?: boolean;
}
export type ExecutionLogLines = ReadonlyArray<ExecutionLogLine>;

const MAX_LINES = 200;
const MAX_THINKING_CHARS = 4000;

const TIANYAN_STAGE_LABELS: Record<string, string> = {
  aggregate: "聚合世界观", ontology: "本体生成", graph: "构建图谱",
  "graph-done": "图谱完成", agents: "智能体生成", prepare: "准备推演", 落库: "落库",
};

const append = (previous: ExecutionLogLines, line: ExecutionLogLine): ExecutionLogLines =>
  [...previous, line].slice(-MAX_LINES);

const replaceLast = (previous: ExecutionLogLines, id: string, patch: Partial<ExecutionLogLine>): ExecutionLogLines => {
  for (let index = previous.length - 1; index >= 0; index -= 1) {
    if (previous[index].id !== id) continue;
    const next = previous.slice();
    next[index] = { ...previous[index], ...patch };
    return next;
  }
  return previous;
};

const labelOfTool = (data: Record<string, unknown>): string => {
  if (typeof data.label === "string" && data.label.trim()) return data.label;
  if (typeof data.tool === "string" && data.tool.trim()) return data.tool;
  return "工具调用";
};

/** 一条事件进一条（或更新一条）日志。事件不带身份时按 ctx 过滤。 */
export function reduceExecutionLog(
  previous: ExecutionLogLines,
  event: Pick<AgentEvent, "type" | "data">,
  context: { readonly bookId?: string } = {},
): ExecutionLogLines {
  const data = (event.data ?? {}) as Record<string, unknown>;
  if (context.bookId && typeof data.bookId === "string" && data.bookId && data.bookId !== context.bookId) return previous;
  const now = Date.now();

  if (event.type === "thinking:start") {
    return append(previous, { id: `thinking:${now}:${previous.length}`, at: now, kind: "thinking", label: "思考中" });
  }
  if (event.type === "thinking:delta" && typeof data.text === "string" && data.text) {
    const last = previous.at(-1);
    if (last?.kind === "thinking" && last.thinkSeconds === undefined) {
      const text = (last.text ?? "") + data.text;
      return replaceLast(previous, last.id, { text: text.length > MAX_THINKING_CHARS ? text.slice(-MAX_THINKING_CHARS) : text });
    }
    return append(previous, { id: `thinking:${now}:${previous.length}`, at: now, kind: "thinking", label: "思考中", text: data.text.slice(0, MAX_THINKING_CHARS) });
  }
  if (event.type === "thinking:end") {
    const last = previous.at(-1);
    if (last?.kind === "thinking" && last.thinkSeconds === undefined) {
      const seconds = typeof data.durationMs === "number" ? Math.max(1, Math.round(data.durationMs / 1000)) : Math.max(1, Math.round((now - last.at) / 1000));
      return replaceLast(previous, last.id, { thinkSeconds: seconds, label: `思考 · ${seconds} 秒` });
    }
    return previous;
  }
  if (event.type === "tool:start") {
    const stages = Array.isArray(data.stages) ? data.stages.filter((item): item is string => typeof item === "string") : [];
    return append(previous, { id: `tool:${String(data.id ?? now)}`, at: now, kind: "tool",
      label: labelOfTool(data), ...(stages.length ? { detail: stages.join(" · ") } : {}) });
  }
  if (event.type === "tool:end") {
    const id = `tool:${String(data.id ?? now)}`;
    const failed = data.isError === true;
    for (let index = previous.length - 1; index >= 0; index -= 1) {
      const line = previous[index];
      if (line.kind === "tool" && !line.done && (line.id === id || line.label === labelOfTool(data))) {
        const next = previous.slice();
        next[index] = { ...line, done: true, detail: `${line.detail ? `${line.detail} · ` : ""}${failed ? "失败" : "完成"}`, ...(failed ? { level: "error" as const } : {}) };
        return next;
      }
    }
    return append(previous, { id, at: now, kind: "tool", label: labelOfTool(data), detail: failed ? "失败" : "完成", done: true, ...(failed ? { level: "error" as const } : {}) });
  }
  if (event.type === "llm:progress") {
    const chars = typeof data.totalChars === "number" && Number.isFinite(data.totalChars) ? Math.max(0, Math.floor(data.totalChars)) : 0;
    const seconds = typeof data.elapsedMs === "number" ? Math.max(1, Math.round(data.elapsedMs / 1000)) : 0;
    const done = data.status === "done";
    const detail = chars > 0 ? `已输出 ${chars.toLocaleString("zh-Hans-CN")} 字符${seconds ? ` · ${seconds} 秒` : ""}` : undefined;
    const line: ExecutionLogLine = { id: "llm", at: now, kind: "llm", label: done ? "模型输出完成" : "读取模型输出", ...(detail ? { detail } : {}) };
    const last = previous.at(-1);
    if (last?.id === "llm") return replaceLast(previous, "llm", line);
    return append(previous, line);
  }
  if (event.type === "log") {
    const level = data.level === "warn" || data.level === "error" ? data.level : "info";
    const message = typeof data.message === "string" ? data.message : JSON.stringify(data.message ?? "");
    return append(previous, { id: `log:${now}:${previous.length}`, at: now, kind: "log", label: message, level });
  }
  if (event.type === "creation-loop:activity" && Array.isArray(data.items)) {
    let next = previous;
    for (const item of data.items as Array<Record<string, unknown>>) {
      if (typeof item.stage !== "string") continue;
      const stage = CRAFT_LABELS[item.stage] ?? item.stage;
      const id = `stage:${String(data.stepId ?? "loop")}:${item.stage}`;
      const message = typeof item.message === "string" ? item.message : "";
      const status = item.status === "running" ? "running" : item.status === "error" ? "error" : "done";
      const existing = [...next].reverse().find(line => line.id === id);
      if (status === "running") {
        next = existing ? replaceLast(next, id, { detail: message }) : append(next, { id, at: now, kind: "activity", label: stage, detail: message });
      } else if (existing && existing.detail !== message) {
        next = replaceLast(next, id, { detail: message, ...(status === "error" ? { level: "error" as const } : {}) });
      }
    }
    return next;
  }
  if (event.type === "deconstruction:activity") {
    if (typeof data.label !== "string" || !data.label) return previous;
    const id = typeof data.sequence === "number" && data.sequence > 0 ? `dc:${data.sequence}` : `dc:${now}:${previous.length}`;
    if (previous.some(line => line.id === id)) return previous;
    const at = typeof data.at === "string" ? Date.parse(data.at) : now;
    return append(previous, { id, at: Number.isFinite(at) ? at : now, kind: "activity", label: data.label,
      ...(typeof data.detail === "string" && data.detail ? { detail: data.detail } : {}) });
  }
  if (event.type === "deconstruction:llm") {
    const chars = typeof data.totalChars === "number" ? Math.max(0, Math.floor(data.totalChars)) : 0;
    const last = previous.at(-1);
    const current = last?.id.startsWith("dc-llm:") ? last.id : undefined;
    const at = typeof data.at === "string" ? Date.parse(data.at) : now;
    const line: ExecutionLogLine = { id: current ?? `dc-llm:${now}:${previous.length}`, at: Number.isFinite(at) ? at : now, kind: "llm", label: "模型输出",
      detail: chars > 0 ? `已输出 ${chars.toLocaleString("zh-Hans-CN")} 字符` : undefined };
    if (current) return replaceLast(previous, current, line);
    return append(previous, line);
  }
  if (event.type === "tianyan:pipeline-progress" && typeof data.stage === "string") {
    return append(previous, { id: `ty:${data.stage}:${now}`, at: now, kind: "activity", label: TIANYAN_STAGE_LABELS[data.stage] ?? data.stage });
  }
  return previous;
}

/** 结束后的一行摘要：N 条日志 · 耗时。 */
export function executionLogSummary(lines: ExecutionLogLines): string {
  if (!lines.length) return "";
  const first = lines[0].at || lines[lines.length - 1].at;
  const last = lines[lines.length - 1].at || first;
  const seconds = Math.max(1, Math.round((last - first) / 1000));
  return `本轮 ${lines.length} 条日志 · ${seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`}`;
}
