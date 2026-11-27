import { afterEach, describe, expect, it } from "vitest";
import { setSourceReferencePort, sourceReferenceBase, sourceReferenceFor, sourceReferenceOrSkip, type SourceReferenceRequest } from "../creation-loop/source-reference.js";

const request = (templateIds: string[]): SourceReferenceRequest => ({
  bookId: "b", templateIds, stage: "chapter", query: "第1章", chapterStart: 1, chapterEnd: 1, targetChapters: 500,
});

describe("写书取母本素材", () => {
  afterEach(() => setSourceReferencePort(null));

  it("步骤没传母本 ID 时仍进入作品级恢复入口", async () => {
    setSourceReferencePort(async r => r.bookId === "b" ? "已保存母本素材" : "");
    await expect(sourceReferenceFor(request([]))).resolves.toBe("已保存母本素材");
  });

  it("选了母本但查询返回空文本不能继续写", async () => {
    setSourceReferencePort(async () => "  ");
    await expect(sourceReferenceFor(request(["novel-source-x-aaaaaaaaaaaa"]))).rejects.toThrow(/为空/);
  });

  it("没选母本的书不查、不报错", async () => {
    await expect(sourceReferenceFor(request(["remold-policy"]))).resolves.toBe("");
  });

  it("选了母本却没装配查询端：直接报错，不让「母本没用上」悄悄发生", async () => {
    await expect(sourceReferenceFor(request(["novel-source-x-aaaaaaaaaaaa", "remold-policy"]))).rejects.toThrow(/未装配/u);
  });

  it("装配后按请求原样转给查询端", async () => {
    const seen: SourceReferenceRequest[] = [];
    setSourceReferencePort(async (r) => { seen.push(r); return "母本素材块"; });
    await expect(sourceReferenceFor(request(["novel-source-x-aaaaaaaaaaaa"]))).resolves.toBe("母本素材块");
    expect(seen[0]).toMatchObject({ stage: "chapter", chapterStart: 1 });
  });

  it("云端母本同样进入后续创作取材链", async () => {
    const seen: SourceReferenceRequest[] = [];
    setSourceReferencePort(async (r) => { seen.push(r); return "云端母本章卡"; });
    await expect(sourceReferenceFor(request(["cloud:source-slug"]))).resolves.toBe("云端母本章卡");
    expect(seen[0]?.templateIds).toEqual(["cloud:source-slug"]);
  });

  it("云端母本没装查询端时不能静默跳过", async () => {
    await expect(sourceReferenceFor(request(["cloud:source-slug"]))).rejects.toThrow(/未装配/u);
  });

  it("二创方向优先取意图卡原文，没有才用灵感", () => {
    expect(sourceReferenceBase({ bookId: "b", templateIds: ["novel-source-x"], targetChapters: 300, inspiration: "灵感", intentCard: { instruction: "把魔门换成仙门" } }))
      .toEqual({ bookId: "b", templateIds: ["novel-source-x"], targetChapters: 300, direction: "把魔门换成仙门" });
    expect(sourceReferenceBase({ bookId: "b", inspiration: "灵感" }).direction).toBe("灵感");
  });

  it("母本证据读取失败时把可重试错误交回原写书流程", async () => {
    setSourceReferencePort(async () => { throw new Error("图谱连接超时"); });
    const notes: string[] = [];
    await expect(sourceReferenceOrSkip(request(["novel-source-x-aaaaaaaaaaaa"]), (m) => notes.push(m)))
      .rejects.toThrow(/母本素材读取失败.*图谱连接超时.*重试/u);
    expect(notes).toEqual(["这一章母本素材暂不可用（图谱连接超时），可重试本步骤。"]);
  });
});
