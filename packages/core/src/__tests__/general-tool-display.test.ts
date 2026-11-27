import { describe, expect, it } from "vitest";
import { generalToolDisplay } from "../agent/interaction/tool-display.js";

const secret = "private-query https://user:password@example.com/path?token=secret";
const ref = { id: "saved", revision: 2, kind: "report" as const, title: secret };
const span = (start: number, end: number, page?: number) => ({ attachmentId: "a", revision: 3, start, end, ...(page ? { page } : {}) });
const display = (name: string, details?: unknown, args: unknown = { revision: 3 }) => generalToolDisplay({
  name, label: name, args, stage: "finished", result: { details },
});

describe("General tool display whitelist", () => {
  it("uses human labels and only safe requested scope on start", () => {
    const result = generalToolDisplay({ name: "read_attachment", label: "read_attachment", stage: "started",
      args: { attachmentId: secret, revision: 3, chapterId: secret, cursor: 120, maxChars: 800 } });
    expect(result.label).toBe("读取材料");
    expect(result.summary).toContain("版本 3");
    expect(result.summary).toContain("字符位置 120");
    expect(result.summary).toContain("最多 800 字符");
    expect(result.summary).not.toContain(secret);
    expect(result.summary).not.toContain("已读取");
  });

  it("projects attachment counts without filenames or metadata", () => {
    const result = display("list_attachments", [{ filename: secret }, { filename: secret }]);
    expect(result).toEqual({ label: "查看材料", summary: "返回 2 份材料" });
  });

  it("projects outline size and actual returned revision, without section titles", () => {
    const result = display("get_document_outline", { attachment: { revision: 4, filename: secret }, sections: [
      { title: secret, span: span(0, 10, 2) }, { title: secret, span: span(10, 20, 4) },
    ] });
    expect(result.label).toBe("查看材料目录");
    expect(result.summary).toContain("版本 4");
    expect(result.summary).toContain("2 个目录分段");
    expect(result.summary).not.toContain(secret);
  });

  it("projects actual read ranges and page bounds without claiming unread gaps were read", () => {
    const result = display("read_attachment", { attachmentId: "a", revision: 3, text: secret,
      citations: [span(100, 180, 2), span(260, 300, 4)], truncated: true, nextCursor: 300 });
    expect(result.summary).toContain("2 个引用分段");
    expect(result.summary).toContain("字符位置 100–300");
    expect(result.summary).toContain("跨度内含间隔");
    expect(result.summary).toContain("页码范围 2–4");
    expect(result.summary).toContain("还有后续内容");
    expect(result.summary).toContain("下一字符位置 300");
    expect(result.summary).not.toContain(secret);
  });

  it("does not imply whole-book completion when a chapter-scoped read ends", () => {
    const result = display("read_attachment", { attachmentId: "a", revision: 3, citations: [span(100, 180)],
      text: secret, truncated: false, nextCursor: null }, { revision: 3, chapterId: secret });
    expect(result.summary).toContain("本次读取范围已返回");
    expect(result.summary).not.toMatch(/全书|全文已|完整阅读/);
  });

  it("reports only matched and searched segment counts with search pagination", () => {
    const result = display("search_attachment", { attachmentId: "a", revision: 3, matches: [
      { text: secret, span: span(0, 20) }, { text: secret, span: span(30, 60) },
    ], searchedSegments: 8, truncated: true, nextCursor: 12, scope: secret }, { query: secret, revision: 3 });
    expect(result.label).toBe("搜索材料");
    expect(result.summary).toContain("返回 2 处匹配");
    expect(result.summary).toContain("已搜索 8 个分段");
    expect(result.summary).toContain("下一分段位置 12");
    expect(result.summary).not.toContain(secret);
  });

  it("keeps empty matches truthful without inferring no matches outside this page", () => {
    const result = display("search_attachment", { revision: 3, matches: [], searchedSegments: 100, truncated: true, nextCursor: 100 });
    expect(result.summary).toContain("返回 0 处匹配");
    expect(result.summary).toContain("还有后续分段");
    expect(result.summary).not.toContain("没有匹配");
  });

  it("projects research evidence counts and partial failures without raw content or confidence claims", () => {
    const result = display("research_web", { kind: "research_report", topic: secret, markdown: secret,
      sources: [{ url: secret, snippet: secret }, { url: secret, excerpt: secret }],
      partialFailures: [secret], confidence: "high", reportUrl: secret });
    expect(result.label).toBe("查找网络资料");
    expect(result.summary).toContain("返回 2 条来源记录");
    expect(result.summary).toContain("1 项采集失败");
    expect(result.summary).toContain("尚未独立核验事实");
    expect(result.summary).not.toContain(secret);
    expect(result.summary).not.toMatch(/高可信|已核实|high/);
  });

  it("does not count fake receipt artifacts, only validated host-provided committed refs", () => {
    const input = { name: "research_web", label: "Research Web", args: {}, stage: "finished" as const,
      result: { details: { kind: "research_report", sources: [], partialFailures: [], artifacts: [ref] } } };
    expect(generalToolDisplay(input).summary).not.toContain("产物");
    expect(generalToolDisplay({ ...input, artifacts: [ref, ref, { ...ref, revision: 0 }] }).summary)
      .toContain("已保存 1 项产物");
    expect(generalToolDisplay({ ...input, artifacts: [ref] }).summary).not.toContain(secret);
  });

  it.each([
    ["failed", "工具返回失败，已保留失败回执"],
    ["cancelled", "工具已停止"],
    ["waiting_user", "问题已保存，等待回答"],
    ["waiting_external", "已交给专业任务，等待结果"],
    ["running", "任务仍在执行，等待结果"],
  ])("preserves %s regardless of success-looking stats or raw error messages", (status, expected) => {
    expect(generalToolDisplay({ name: "research_web", label: "Research Web", args: {}, stage: "finished",
      result: { details: { status, message: secret, sources: [{}], partialFailures: [], artifacts: [ref] } }, artifacts: [ref] }).summary).toBe(expected);
  });

  it("honors an explicit execution error ahead of successful details", () => {
    expect(generalToolDisplay({ name: "read_attachment", label: "read_attachment", args: {}, stage: "finished",
      result: { isError: true, details: { status: "succeeded", message: secret, citations: [span(0, 20)] } } }).summary)
      .toBe("工具返回失败，已保留失败回执");
  });

  it("does not project progress percentages or terminal states from partial updates", () => {
    expect(generalToolDisplay({ name: "research_web", label: "Research Web", args: { topic: secret }, stage: "progress",
      result: { details: { progress: 99, status: "succeeded", sources: [{}], message: secret } } }))
      .toEqual({ label: "查找网络资料", summary: "已收到工具进度更新，仍在执行" });
  });

  it("keeps unknown tools on generic lifecycle summaries", () => {
    expect(display("custom_tool", { message: secret, matches: [{}], sources: [{}] }))
      .toEqual({ label: "custom_tool", summary: "结果已保存" });
    expect(display("research", { kind: "research_report", sources: [{}] }).summary).toBe("结果已保存");
  });

  it.each([NaN, Infinity, -1, 1.2, "3", 1e12])("omits invalid or excessive numeric values (%s)", number => {
    const result = display("search_attachment", { revision: number, searchedSegments: number, matches: [], nextCursor: number,
      truncated: true }, { revision: number, cursor: number });
    expect(result.summary).not.toMatch(/版本|已搜索|下一分段位置|NaN|Infinity|1000000000000/);
    expect(result.summary).toContain("返回 0 处匹配");
  });

  it("ignores foreign, inverted, or nonnumeric citation ranges", () => {
    const result = display("read_attachment", { attachmentId: "a", revision: 3, citations: [
      { ...span(0, 20), attachmentId: "foreign" }, span(20, 10), { ...span(0, 20), start: "private" },
    ] });
    expect(result.summary).not.toMatch(/字符位置|引用分段|private|foreign/);
  });

  it("ignores oversized and invalid stats arrays without turning them into counts", () => {
    expect(display("research_web", { kind: "research_report", sources: new Array(100001), partialFailures: 7 }).summary)
      .not.toMatch(/100001|7 项/);
    expect(display("get_document_outline", { sections: "private", attachment: { revision: 0 } }).summary).not.toContain("目录分段");
  });

  it("does not publish unsafe or excessive labels from unknown tool metadata", () => {
    expect(generalToolDisplay({ name: secret, label: secret, args: {}, stage: "started" }).label).toBe("工具执行");
    expect(generalToolDisplay({ name: "custom", label: "x".repeat(1000), args: {}, stage: "started" }).label.length).toBeLessThanOrEqual(80);
  });
});


it("shows search provider and separates HTTP requests from reported search usage", () => {
  const result = display("web_search", { kind: "web_search", resultCount: 2, provider: "parallel",
    httpRequests: 3, usage: { searchRequests: 1, totalTokens: 12 }, authMode: "keyless" });
  expect(result.summary).toBe("返回 2 条来源记录 · 来源 parallel · HTTP 请求 3 次 · 搜索用量 1 次 · 原生报告 12 tokens · 尚未独立核验事实");
  expect(display("web_search", { kind: "web_search", provider: secret, httpRequests: -1 }).summary).not.toContain(secret);
});
