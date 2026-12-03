import { ArtifactRefSchema, type ArtifactRef } from "../general/contracts.js";

// Skoob host projection. This is not an upstream OMP source port.
const labels = {
  list_attachments: "查看材料", get_document_outline: "查看材料目录", read_attachment: "读取材料",
  search_attachment: "搜索材料", research_web: "查找网络资料",
  web_search: "搜索网页", fetch_url: "读取网页",
  delegate_task: "资料核对", agent_subtask: "资料核对",
} as const;
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
// Display bounds also prevent hostile numeric/string coercion and unbounded scans.
const integer = (value: unknown, minimum = 0): number | undefined => typeof value === "number"
  && Number.isSafeInteger(value) && value >= minimum && value <= 1_000_000_000 ? value : undefined;
const list = (value: unknown): unknown[] | undefined => Array.isArray(value) && value.length <= 100_000 ? value : undefined;
const countRecords = (value: unknown): number | undefined => {
  const items = list(value);
  return items?.every(item => item !== null && typeof item === "object" && !Array.isArray(item)) ? items.length : undefined;
};
function safeLabel(label: string): string {
  // The label is host metadata, never a model argument or receipt field.
  return label.length > 0 && label.length <= 80 && !/[\x00-\x1f\x7f]|[/:@?=]|[\u202a-\u202e\u2066-\u2069]/u.test(label)
    ? label : "工具执行";
}

function readRange(details: Record<string, unknown>): string[] {
  const citations = list(details.citations)?.map(record).filter(span => typeof details.attachmentId === "string"
    && span.attachmentId === details.attachmentId && integer(span.revision, 1) !== undefined && span.revision === details.revision
    && integer(span.start) !== undefined && integer(span.end) !== undefined && Number(span.end) >= Number(span.start));
  if (!citations?.length) return [];
  const ranges = citations.map(span => ({ start: span.start as number, end: span.end as number })).sort((a, b) => a.start - b.start);
  let end = ranges[0]!.end;
  let gaps = false;
  for (const range of ranges.slice(1)) { gaps ||= range.start > end; end = Math.max(end, range.end); }
  const result = [`返回 ${citations.length} 个引用分段`, `字符位置 ${ranges[0]!.start}–${end}${gaps ? "（跨度内含间隔）" : ""}`];
  const pages = citations.map(span => integer(span.page, 1)).filter((page): page is number => page !== undefined);
  if (pages.length) {
    const first = pages.reduce((a, b) => Math.min(a, b));
    const last = pages.reduce((a, b) => Math.max(a, b));
    result.push(first === last ? `页码 ${first}` : `页码范围 ${first}–${last}`);
  }
  return result;
}

function pagination(details: Record<string, unknown>, unit: "字符" | "分段"): string[] {
  if (details.truncated !== true) return [];
  const next = integer(details.nextCursor);
  return [`还有后续${unit === "字符" ? "内容" : "分段"}`, ...(next === undefined ? [] : [`下一${unit}位置 ${next}`])];
}

function safeProgressText(result?: { content?: ReadonlyArray<{ type?: string; text?: string }>; details?: unknown }): string | undefined {
  if (!result) return undefined;
  const details = record(result.details);
  // Only project explicit host-curated progress labels; never leak raw message/content/URLs/credentials.
  const candidate = [details.progressText, details.stageLabel]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0);
  if (!candidate) return undefined;
  const cleaned = candidate.replace(/[\x00-\x1f\x7f]|[\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/gu, " ").trim();
  if (!cleaned || /https?:\/\/|[:@?=]/u.test(cleaned)) return undefined;
  return cleaned.length > 120 ? `${cleaned.slice(0, 119)}…` : cleaned;
}

/** Call finished only after the receipt is durable. Artifacts must be committed, owned host refs. */
export function generalToolDisplay(input: {
  name: string; label: string; args: unknown; stage: "started" | "progress" | "finished";
  result?: { content?: ReadonlyArray<{ type?: string; text?: string }>; details?: unknown; isError?: boolean }; artifacts?: readonly ArtifactRef[];
}): { label: string; summary: string } {
  const known = Object.hasOwn(labels, input.name);
  const label = known ? labels[input.name as keyof typeof labels] : safeLabel(input.label);
  if (input.stage === "progress") return { label, summary: safeProgressText(input.result) ?? "已收到工具进度更新，仍在执行" };
  const args = record(input.args);
  if (input.stage === "started") {
    const parts = [known ? `正在${label}` : "正在执行"];
    if (["read_attachment", "search_attachment", "get_document_outline"].includes(input.name)) {
      const revision = integer(args.revision, 1);
      if (revision !== undefined) parts.push(`版本 ${revision}`);
    }
    if (input.name === "read_attachment") {
      const cursor = integer(args.cursor);
      const maxChars = integer(args.maxChars, 1);
      if (cursor !== undefined) parts.push(`从字符位置 ${cursor} 开始`);
      if (maxChars !== undefined && maxChars <= 24_000) parts.push(`最多 ${maxChars} 字符`);
    }
    if (input.name === "search_attachment") {
      const cursor = integer(args.cursor);
      if (cursor !== undefined) parts.push(`从分段位置 ${cursor} 开始`);
    }
    return { label, summary: parts.join(" · ") };
  }

  const details = record(input.result?.details);
  if (input.result?.isError || details.status === "failed") return { label, summary: "工具返回失败，已保留失败回执" };
  if (details.status === "cancelled") return { label, summary: "工具已停止" };
  if (details.status === "waiting_user") return { label, summary: "问题已保存，等待回答" };
  if (details.status === "waiting_external") return { label, summary: "已交给专业任务，等待结果" };
  if (details.status === "running") return { label, summary: "任务仍在执行，等待结果" };
  const parts: string[] = [];
  const revision = integer(input.name === "get_document_outline" ? record(details.attachment).revision : details.revision, 1);
  if (["read_attachment", "search_attachment", "get_document_outline"].includes(input.name) && revision !== undefined) parts.push(`版本 ${revision}`);
  switch (input.name) {
    case "list_attachments": {
      const count = countRecords(input.result?.details);
      if (count !== undefined) parts.push(`返回 ${count} 份材料`);
      break;
    }
    case "get_document_outline": {
      const count = countRecords(details.sections);
      if (count !== undefined) parts.push(`返回 ${count} 个目录分段`);
      break;
    }
    case "read_attachment":
      parts.push(...readRange(details), ...pagination(details, "字符"));
      if (details.truncated === false) parts.push("本次读取范围已返回");
      break;
    case "search_attachment": {
      const count = countRecords(details.matches);
      const searched = integer(details.searchedSegments);
      if (count !== undefined && count <= 50) parts.push(`返回 ${count} 处匹配`);
      if (searched !== undefined && searched <= 100) parts.push(`已搜索 ${searched} 个分段`);
      parts.push(...pagination(details, "分段"));
      break;
    }
    case "web_search": {
      if (details.kind !== "web_search") break;
      const count = integer(details.resultCount);
      if (count !== undefined && count <= 10) parts.push(`返回 ${count} 条来源记录`);
      if (typeof details.provider === "string" && ["public", "duckduckgo", "startpage", "google", "ecosia", "mojeek",
        "brave", "tavily", "exa", "jina", "kagi", "firecrawl", "parallel", "zai", "kimi", "tinyfish",
        "synthetic", "ollama", "searxng"].includes(details.provider)) parts.push(`来源 ${details.provider}`);
      const requests = integer(details.httpRequests);
      if (requests !== undefined) parts.push(`HTTP 请求 ${requests} 次`);
      const usage = record(details.usage);
      const searches = integer(usage.searchRequests);
      const tokens = integer(usage.totalTokens);
      if (searches !== undefined) parts.push(`搜索用量 ${searches} 次`);
      if (tokens !== undefined) parts.push(`原生报告 ${tokens} tokens`);
      parts.push("尚未独立核验事实");
      break;
    }
    case "fetch_url": {
      if (details.kind !== "web_page") break;
      const chars = integer(details.returnedChars);
      if (chars !== undefined) parts.push(`返回 ${chars} 字符网页内容`);
      parts.push("尚未独立核验事实");
      break;
    }
    case "research_web": {
      if (details.kind !== "research_report") break;
      const count = countRecords(details.sources);
      const failures = list(details.partialFailures);
      if (count !== undefined) parts.push(`返回 ${count} 条来源记录`);
      if (failures?.length && failures.every(item => typeof item === "string")) parts.push(`${failures.length} 项采集失败`);
      parts.push("仅完成资料采集，尚未独立核验事实");
      break;
    }
  }
  const artifacts = new Set<string>();
  for (const value of list(input.artifacts) ?? []) {
    const parsed = ArtifactRefSchema.safeParse(value);
    if (parsed.success) artifacts.add(`${parsed.data.id}:${parsed.data.revision}`);
  }
  if (artifacts.size) parts.push(`已保存 ${artifacts.size} 项产物`);
  return { label, summary: parts.join(" · ") || "结果已保存" };
}
