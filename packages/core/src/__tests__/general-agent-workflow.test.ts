import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { runGeneralDeconstruction, type GeneralSourceDocument, type GeneralDeconstructionPorts } from "../agent/general/workflow-adapter.js";

const sections = [
  { chapterId: "chapter-1", title: "第一章 雨桥", text: "第一章 雨桥\n暗号是雨桥七响。\n" },
  { chapterId: "chapter-2", title: "第二章 盐塔", text: "第二章 盐塔\n蓝鹊住在第十三层。\n" },
  { chapterId: "chapter-3", title: "第三章 归舟", text: "第三章 归舟\n钥匙藏在红色船灯。\n" },
];
function document(id = "upload-new"): GeneralSourceDocument {
  let offset = 0;
  return { ref: { kind: "attachment", id, revision: 1 }, filename: "同名小说.txt", originalBytes: Buffer.from(sections.map(section => section.text).join("")),
    sections: sections.map(section => {
      const start = offset; offset += Array.from(section.text).length;
      return { ...section, spans: [{ attachmentId: id, revision: 1, start, end: offset, chapterId: section.chapterId }] };
    }),
  };
}
function ports(doc = document()) {
  const files = new Map<string, string | Uint8Array>();
  const register = vi.fn(async () => undefined);
  const start = vi.fn(async (_input: Parameters<GeneralDeconstructionPorts["start"]>[0]) => ({ title: "同名小说", chapterCount: doc.sections.length }));
  const recordExternal = vi.fn(async (_task: Parameters<GeneralDeconstructionPorts["recordExternal"]>[0]) => undefined);
  const api: GeneralDeconstructionPorts = {
    loadSource: vi.fn(async source => { expect(source).toEqual(doc.ref); return doc; }),
    existing: vi.fn(async () => null), recordExternal, start,
    writer: () => ({ putOriginal: async (name, bytes) => { files.set("original:" + name, bytes); },
      putCanonical: async text => { files.set("canonical", text); },
      putAnalysisFile: async (path, text) => { files.set(path, text); }, register,
    }),
  };
  return { api, files, register, start, recordExternal };
}
const context = { ownerId: "owner", sessionId: "session", runId: "run", stepKey: "step" };

it("keeps the complete publisher original but excludes its license from chapter analysis and uses supplied book metadata", async () => {
  const doc = document();
  const header = "Project Gutenberg metadata\n*** START OF THE PROJECT GUTENBERG EBOOK 雨桥 ***\n";
  const trailer = "\n*** END OF THE PROJECT GUTENBERG EBOOK 雨桥 ***\n" + "English license text.\n".repeat(2000);
  doc.sections.unshift({ chapterId: "preface", title: "前言", text: header, spans: [] });
  doc.sections[doc.sections.length - 1]!.text += trailer;
  doc.originalBytes = Buffer.from(doc.sections.map(section => section.text).join(""));
  const f = ports(doc);
  const result = await runGeneralDeconstruction(context, { source: doc.ref, scope: { kind: "full" }, title: "雨桥", author: "作者甲" }, f.api);
  expect(result.chapterCount).toBe(3);
  expect(f.register).toHaveBeenCalledWith(expect.objectContaining({ title: "雨桥", author: "作者甲", chapterCount: 3 }));
  expect(f.files.get("original:同名小说.txt")).toEqual(doc.originalBytes);
  expect(f.files.get("canonical")).not.toContain("Gutenberg");
  expect(f.files.get("canonical")).not.toContain("English license");
  expect(f.files.get("canonical")).toContain("钥匙藏在红色船灯");
  expect([...f.files.keys()].filter(key => key.startsWith("chapters/") && key.endsWith(".md"))).toHaveLength(3);
});

it("ingests the exact first-turn attachment without searching titles or creating a formal book", async () => {
  const fixture = ports();
  const result = await runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "full" } }, fixture.api);
  expect(result.status).toBe("running");
  expect(result.chapterCount).toBe(3);
  expect(fixture.api.loadSource).toHaveBeenCalledWith({ kind: "attachment", id: "upload-new", revision: 1 });
  expect(fixture.files.get("original:同名小说.txt")).toEqual(document().originalBytes);
  expect(fixture.files.get("canonical")).toContain("雨桥七响");
  expect(fixture.start).toHaveBeenCalledWith(expect.objectContaining({ sourceId: result.sourceId, license: "licensed" }));
  expect(fixture.recordExternal.mock.invocationCallOrder[0]).toBeLessThan(fixture.start.mock.invocationCallOrder[0]!);
  expect(result.trace.originalSha256).toBe(createHash("sha256").update(document().originalBytes).digest("hex"));
});

it("keeps different content with the same title distinct and defaults missing title from the filename", async () => {
  const first = ports(document("first")), second = ports(document("second"));
  const other = document("second"); other.originalBytes = Buffer.from("同名书的另一份不同原文");
  second.api.loadSource = async () => other;
  const a = await runGeneralDeconstruction(context, { source: document("first").ref, scope: { kind: "full" } }, first.api);
  const b = await runGeneralDeconstruction(context, { source: document("second").ref, scope: { kind: "full" } }, second.api);
  expect(a.sourceId).not.toBe(b.sourceId);
  expect(a.title).toBe("同名小说");
  expect(first.register).toHaveBeenCalledWith(expect.objectContaining({ title: "同名小说" }));
});

it("serializes duplicate requests before checking existing work, even from different uploads", async () => {
  const fixture = ports(); let tail = Promise.resolve(); let task: any = null;
  fixture.api.loadSource = async source => document(source.id);
  fixture.api.withRequestLock = async (_key, execute) => {
    const previous = tail; let release!: () => void;
    tail = new Promise<void>(resolve => { release = resolve; });
    await previous; try { return await execute(); } finally { release(); }
  };
  fixture.api.existing = async () => task;
  fixture.start.mockImplementation(async input => {
    await new Promise(resolve => setImmediate(resolve));
    task = { externalId: input.workflowId, sourceId: input.sourceId, title: "同名小说", chapterCount: 3, status: "running" };
    return task;
  });
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => runGeneralDeconstruction({ ...context, runId: `run-${i}` },
    { source: document(`upload-${i}`).ref, scope: { kind: "full" } }, fixture.api)));
  expect(fixture.start).toHaveBeenCalledOnce(); expect(fixture.register).toHaveBeenCalledOnce();
  expect(new Set(results.map(result => result.sourceId)).size).toBe(1);
  expect(new Set(results.map(result => result.externalId)).size).toBe(1);
});

it("reports the original storage permission failure instead of a missing chapter or generic interruption", async () => {
  const fixture = ports(); const writer = fixture.api.writer("source");
  fixture.api.writer = () => ({ ...writer, putOriginal: async () => {
    throw Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403, requestId: "denied-request" } });
  } });
  const result = await runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "full" } }, fixture.api);
  expect(result).toMatchObject({ status: "failed", code: "AccessDenied", message: expect.stringMatching(/保存原件.*AccessDenied.*HTTP 403.*denied-request/) });
  expect(fixture.start).not.toHaveBeenCalled();
});

it("retains the full source while dispatching only the requested chapter numbers", async () => {
  const fixture = ports();
  const result = await runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "chapters", chapterIds: ["chapter-2"] }, focus: "分析视角" }, fixture.api);
  expect(result.chapterCount).toBe(3);
  expect(fixture.start).toHaveBeenCalledWith(expect.objectContaining({ chapterNumbers: [2] }));
  expect(fixture.files.get("canonical")).toContain("第2章 盐塔");
  expect(fixture.files.get("canonical")).toContain("雨桥七响");
  expect(fixture.files.get("canonical")).toContain("红色船灯");
  expect(result.trace.scope).toEqual({ kind: "chapters", chapterIds: ["chapter-2"] });
  expect(result.trace.chapterMap[1]?.originalSpans).toEqual(document().sections[1]?.spans);
  expect(JSON.parse(String(fixture.files.get("general-source-trace.json"))).focus).toBe("分析视角");
});

it("reuses an existing durable source task instead of starting a second workflow", async () => {
  const fixture = ports();
  const first = await runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "full" } }, fixture.api);
  fixture.api.existing = vi.fn(async () => first);
  const retried = await runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "full" } }, fixture.api);
  expect(retried.reused).toBe(true);
  expect(retried.externalId).toBe(first.externalId);
  expect(fixture.start).toHaveBeenCalledOnce();
});

it("rejects missing chapters or a mismatched revision before dispatch and respects cancellation", async () => {
  const fixture = ports();
  await expect(runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "chapters", chapterIds: ["missing"] } }, fixture.api)).rejects.toThrow("chapter");
  fixture.api.loadSource = async () => ({ ...document(), ref: { ...document().ref, revision: 2 } });
  await expect(runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "full" } }, fixture.api)).rejects.toThrow("revision");
  const controller = new AbortController(); controller.abort();
  await expect(runGeneralDeconstruction({ ...context, signal: controller.signal }, { source: document().ref, scope: { kind: "full" } }, fixture.api)).rejects.toThrow();
  expect(fixture.start).not.toHaveBeenCalled();
});

it("keeps source identity stable across trial and full-book scopes", async () => {
  const a = await runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "chapters", chapterIds: ["chapter-1"] } }, ports().api);
  const b = await runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "full" } }, ports().api);
  expect(a.sourceId).toBe(b.sourceId);
});

it("keeps prefaces and inline section headings without treating them as novel chapters", async () => {
  const doc = document();
  doc.sections.splice(1, 0, { chapterId: "lesson", title: "第一节课", text: "第一节课\n这是上一章正文。\n", spans: [] });
  doc.sections.unshift({ chapterId: "preface", title: "正文", text: "书籍简介\n", spans: [] });
  const fixture = ports(doc);
  const result = await runGeneralDeconstruction(context, { source: doc.ref, scope: { kind: "chapters", chapterIds: ["chapter-1"] } }, fixture.api);
  expect(result.chapterCount).toBe(3);
  expect(fixture.files.get("canonical")).toContain("书籍简介");
  expect(fixture.files.get("canonical")).toContain("这是上一章正文");
  expect(fixture.start).toHaveBeenCalledWith(expect.objectContaining({ chapterNumbers: [1] }));
});

it("continues a paused source with a new scope without ingesting another copy", async () => {
  const fixture = ports();
  const first = await runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "chapters", chapterIds: ["chapter-1"] } }, fixture.api);
  fixture.api.existing = async () => ({ ...first, status: "paused" });
  fixture.api.resume = vi.fn(async () => true);
  await runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "chapters", chapterIds: ["chapter-1", "chapter-2"] } }, fixture.api);
  expect(fixture.api.resume).toHaveBeenCalledWith({ sourceId: first.sourceId, chapterNumbers: [1, 2] });
  expect(fixture.register).toHaveBeenCalledOnce();
});

it.each(["paused", "failed", "running", "succeeded"] as const)("marks only an actual existing-task continuation as resume (%s)", async status => {
  const fixture = ports();
  const first = await runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "full" } }, fixture.api);
  fixture.api.existing = async () => ({ ...first, status });
  fixture.api.resume = vi.fn(async () => true);
  fixture.recordExternal.mockClear();
  await runGeneralDeconstruction({ ...context, runId: "next-run" }, { source: document().ref, scope: { kind: "full" } }, fixture.api);
  const resumes = status === "paused" || status === "failed";
  expect(fixture.api.resume).toHaveBeenCalledTimes(resumes ? 1 : 0);
  expect(fixture.recordExternal).toHaveBeenCalledWith(expect.objectContaining(resumes ? { operation: "resume" } : { externalId: first.externalId }));
  if (!resumes) expect(fixture.recordExternal.mock.calls[0]?.[0]).not.toHaveProperty("operation");
});

it("never resurrects a permanently deleted source ID and uses an idempotent new attempt", async () => {
  const fixture = ports();
  const args = { source: document().ref, scope: { kind: "full" } };
  const old = await runGeneralDeconstruction(context, args, fixture.api);
  fixture.api.readLifecycle = async id => id === old.sourceId ? { deletedAt: "2026-09-20", purgeState: "done" } : null;
  const replacement = await runGeneralDeconstruction({ ...context, runId: "new-run" }, args, fixture.api);
  expect(replacement.sourceId).not.toBe(old.sourceId);
  fixture.api.existing = async id => id === replacement.sourceId ? replacement : null;
  const retry = await runGeneralDeconstruction({ ...context, runId: "new-run" }, args, fixture.api);
  expect(retry.sourceId).toBe(replacement.sourceId);
  expect(retry.reused).toBe(true);
  expect(fixture.start).toHaveBeenCalledTimes(2);
});

it("rejects a soft-deleted source with a restore instruction before ingestion", async () => {
  const fixture = ports();
  fixture.api.readLifecycle = async () => ({ deletedAt: "2026-09-20", purgeState: null });
  await expect(runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "full" } }, fixture.api)).rejects.toThrow(/恢复/u);
  expect(fixture.register).not.toHaveBeenCalled();
  expect(fixture.recordExternal).not.toHaveBeenCalled();
});

it("creates a fresh idempotent attempt only when explicitly requested, preserving the completed source", async () => {
  const fixture = ports(); const args = { source: document().ref, scope: { kind: "full" } };
  const original = await runGeneralDeconstruction(context, args, fixture.api);
  fixture.api.existing = async id => id === original.sourceId ? { ...original, status: "succeeded" } : null;
  expect((await runGeneralDeconstruction(context, args, fixture.api)).sourceId).toBe(original.sourceId);
  const newContext = { ...context, runId: "rebuild-run" };
  const rebuilt = await runGeneralDeconstruction(newContext, { ...args, newAttempt: true }, fixture.api);
  expect(rebuilt.sourceId).not.toBe(original.sourceId);
  expect(fixture.start).toHaveBeenLastCalledWith(expect.objectContaining({ newAttempt: true }));
  fixture.api.existing = async id => id === rebuilt.sourceId ? rebuilt : { ...original, status: "succeeded" };
  expect((await runGeneralDeconstruction(newContext, { ...args, newAttempt: true }, fixture.api)).sourceId).toBe(rebuilt.sourceId);
  expect(fixture.start).toHaveBeenCalledTimes(2);
});

it("allows an explicit new attempt from a soft-deleted attachment copy without restoring the old copy", async () => {
  const fixture = ports(); const args = { source: document().ref, scope: { kind: "full" } };
  const original = await runGeneralDeconstruction(context, args, fixture.api);
  fixture.api.readLifecycle = async id => id === original.sourceId ? { deletedAt: "2026-09-20", purgeState: null } : null;
  const rebuilt = await runGeneralDeconstruction({ ...context, runId: "rebuild" }, { ...args, newAttempt: true }, fixture.api);
  expect(rebuilt.sourceId).not.toBe(original.sourceId);
});

it("offers matching public templates before creating any task or source", async () => {
  const fixture = ports();
  const templates = [{ slug: "public-book", title: "公开拆书", revision: "canonical", href: "/create?tianmo=book&template=public-book" }];
  fixture.api.findPublicTemplates = vi.fn(async () => templates);
  const result = await runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "full" } }, fixture.api);
  expect(result).toMatchObject({ status: "template_available", templates });
  expect(fixture.recordExternal).not.toHaveBeenCalled();
  expect(fixture.register).not.toHaveBeenCalled(); expect(fixture.start).not.toHaveBeenCalled();
  expect(fixture.files.size).toBe(0);
});

it("allows explicit independent deconstruction and still prioritizes the owner's existing task", async () => {
  const fixture = ports(); fixture.api.findPublicTemplates = vi.fn(async () => []);
  const original = await runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "full" }, newAttempt: true }, fixture.api);
  expect(fixture.api.findPublicTemplates).not.toHaveBeenCalled();
  fixture.api.existing = async () => original;
  await runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "full" } }, fixture.api);
  expect(fixture.api.findPublicTemplates).not.toHaveBeenCalled();
  expect(fixture.start).toHaveBeenCalledOnce();
});

it("merges legacy prose headings back into the preceding chapter without losing citations or text", async () => {
  const doc = document();
  const prose = "第一章" + "墨犁在地下水牢中等待，墙上的水滴不停落下。".repeat(8);
  doc.sections.splice(1, 0, { chapterId: "false-heading", title: prose.slice(0, 200), text: prose + "\n", spans: [{ attachmentId: "upload-new", revision: 1, start: 20, end: 180, chapterId: "false-heading" }] });
  const f = ports(doc);
  const result = await runGeneralDeconstruction(context, { source: doc.ref, scope: { kind: "full" } }, f.api);
  expect(result.chapterCount).toBe(3);
  expect(result.trace.chapterMap[0]?.originalSpans).toContainEqual(doc.sections[1]!.spans[0]);
  expect(String(f.files.get("canonical"))).toContain(prose);
  expect(result.trace.chapterMap.some(c => c.title.includes("墨犁"))).toBe(false);
});

it("keeps the dominant Markdown chapter sequence and merges incidental plain headings into its original spans", async () => {
  const doc = document(); doc.sections = [];
  let offset = 0;
  for (let number = 1; number <= 88; number++) {
    const title = `## 第${number}章 正文${number}`;
    const text = title + "\n" + "正文事实。".repeat(240) + "\n";
    doc.sections.push({ chapterId: `chapter-${number}`, title, text, spans: [{ attachmentId: doc.ref.id, revision: 1, chapterId: `chapter-${number}`, start: offset, end: offset + text.length }] });
    offset += text.length;
    if (number === 5) for (const title of ["第一章：残留标题", "第二章：残留标题", "第三章：残留标题"]) {
      const text = title + "\n夹在正文中的资料。\n";
      doc.sections.push({ chapterId: `incidental-${title}`, title, text, spans: [{ attachmentId: doc.ref.id, revision: 1, start: offset, end: offset + text.length }] });
      offset += text.length;
    }
  }
  doc.originalBytes = Buffer.from(doc.sections.map(section => section.text).join(""));
  const f = ports(doc); const result = await runGeneralDeconstruction(context, { source: doc.ref, scope: { kind: "full" } }, f.api);
  expect(result.chapterCount).toBe(88); expect(result.trace.chapterMap).toHaveLength(88);
  expect(result.trace.chapterMap[4]?.originalSpans).toHaveLength(4);
  expect(result.trace.chapterMap.at(-1)?.title).toBe("## 第88章 正文88");
  expect(f.files.get("original:同名小说.txt")).toEqual(doc.originalBytes);
  expect(JSON.parse(String(f.files.get("chapters/index.json")))).toHaveLength(88);
  expect(String(f.files.get("canonical"))).toContain("> 第一章：残留标题");
});
it("returns a recoverable ingestion error to the agent and reuses the same source on retry", async () => {
  const f = ports(); const writer = f.api.writer; let fail = true;
  f.api.writer = id => ({ ...writer(id), putAnalysisFile: async (path, text) => {
    if (fail) throw Object.assign(new Error("private endpoint / secret must not be exposed"), { name: "XMinioInvalidObjectName" });
    await writer(id).putAnalysisFile(path, text);
  } });
  const args = { source: document().ref, scope: { kind: "full" } };
  const first = await runGeneralDeconstruction(context, args, f.api);
  expect(first).toMatchObject({ status: "failed", stage: "ingestion", code: "XMinioInvalidObjectName" });
  expect(first).not.toHaveProperty("requiresUserAction");
  expect(JSON.stringify(first)).not.toContain("private endpoint");
  expect(f.start).not.toHaveBeenCalled();
  fail = false;
  const next = await runGeneralDeconstruction({ ...context, runId: "retry" }, args, f.api);
  expect(next.sourceId).toBe(first.sourceId);
  expect(next.status).toBe("running"); expect(f.start).toHaveBeenCalledOnce();
});

it("does not block ingestion when optional existing-template discovery is unavailable", async () => {
  const f = ports(); f.api.findPublicTemplates = vi.fn(async () => { throw new Error("catalog unavailable"); });
  const result = await runGeneralDeconstruction(context, { source: document().ref, scope: { kind: "full" } }, f.api);
  expect(result.status).toBe("running");
  expect(f.start).toHaveBeenCalledOnce();
});
