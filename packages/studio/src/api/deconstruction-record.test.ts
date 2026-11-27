/**
 * 拆书落库 —— 资产记录 + 母本入库。
 *
 * 一条不能破的规矩：**拆书已经成功了，账本和母本可以补，不能反过来让拆书失败**。
 * 所以外部存储没配、读不到母本、上传失败，一律安全降级。
 *
 * 用例不铺磁盘：产物（novel-skill.json）在 asset_content，母本章节与索引在
 * 对象存储的 analysis-book 下，两者都由这里的 mock 供给——本地磁盘上没有它们，
 * 从磁盘铺出来的用例只会证明一条已经不存在的代码路径还活着。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

const registerAsset = vi.fn();
const uploadSource = vi.fn();
const assetEnabled = vi.fn();
const sourceEnabled = vi.fn();
const catalogEnabled = vi.fn();
const markDeconstruction = vi.fn();
const readCapabilityFile = vi.fn();
const readAnalysisFile = vi.fn();
const listObjectKeys = vi.fn();
vi.mock("@skoob/core/db", () => ({
  registerAsset: (...a: unknown[]) => registerAsset(...a),
  uploadSource: (...a: unknown[]) => uploadSource(...a),
  isAssetRegistryEnabled: () => assetEnabled(),
  isSourceStoreEnabled: () => sourceEnabled(),
  isCatalogEnabled: () => catalogEnabled(),
  markDeconstruction: (...a: unknown[]) => markDeconstruction(...a),
  readCapabilityFile: (...a: unknown[]) => readCapabilityFile(...a),
  readAnalysisFile: (...a: unknown[]) => readAnalysisFile(...a),
  listObjectKeys: (...a: unknown[]) => listObjectKeys(...a),
  analysisBookPrefix: (id: string) => `tianwang/sources/${id}/analysis-book/`,
  query: async () => [],
}));

import { persistDeconstructionRecord } from "./deconstruction-record.js";

const root = "/not/used";
const SKILL = { id: "novel-source-demo", name: "示例 Skill", title: "示例小说" };

/** 铺一份拆书产物：库里的 novel-skill.json + 对象存储里的母本章节。 */
function seed(over: Record<string, unknown> = {}, chapters = ["第一章正文", "第二章正文"]): void {
  readCapabilityFile.mockImplementation(async (id: string, path: string) =>
    id === SKILL.id && path === "novel-skill.json"
      ? JSON.stringify({
          id: SKILL.id, name: SKILL.name,
          sourceBookId: "demo", sourceRevision: "rev1",
          license: "licensed", description: "示例",
          ...over,
        })
      : null);
  const prefix = "tianwang/sources/demo/analysis-book/chapters/";
  const names = chapters.map((_, i) => `000${i + 1}.md`);
  listObjectKeys.mockImplementation(async (p: string) =>
    p === prefix ? names.map((n) => ({ key: `${prefix}${n}`, size: 10 })) : []);
  readAnalysisFile.mockImplementation(async (id: string, rel: string) => {
    if (id !== "demo") return null;
    const i = names.indexOf(rel.replace("chapters/", ""));
    return i >= 0 ? chapters[i]! : null;
  });
}

beforeEach(() => {
  for (const m of [registerAsset, uploadSource, markDeconstruction, readCapabilityFile, readAnalysisFile, listObjectKeys]) m.mockReset();
  readCapabilityFile.mockResolvedValue(null);
  readAnalysisFile.mockResolvedValue(null);
  listObjectKeys.mockResolvedValue([]);
  assetEnabled.mockReturnValue(true); sourceEnabled.mockReturnValue(true);
  catalogEnabled.mockReturnValue(true); markDeconstruction.mockResolvedValue(undefined);
  registerAsset.mockResolvedValue({ id: "42" });
  uploadSource.mockResolvedValue({ blobKey: "s3://skoob-sources/demo/rev1/", chapters: 2, digests: {} });
});

describe("persistDeconstructionRecord", () => {
  it("母本入 S3、资产入库，并把 blobKey 写进记录", async () => {
    seed();
    const r = await persistDeconstructionRecord(root, SKILL);
    expect(r).toMatchObject({ assetId: "42", blobKey: "s3://skoob-sources/demo/rev1/", chapters: 2, agentCount: 0 });

    expect(uploadSource).toHaveBeenCalledWith(expect.objectContaining({
      slug: "demo", sourceRevision: "rev1",
    }));
    const chapters = uploadSource.mock.calls[0]![0].chapters as Array<{ path: string; content: string }>;
    expect(chapters.map((c) => c.path)).toEqual(["chapters/0001.md", "chapters/0002.md"]);
    expect(chapters.map((c) => c.content)).toEqual(["第一章正文", "第二章正文"]);
    expect(registerAsset).toHaveBeenCalledWith(expect.objectContaining({
      type: "book", slug: "demo", blobKey: "s3://skoob-sources/demo/rev1/",
    }));
  });

  /*
   * 章节要按名字排序后再传：对象存储的 list 不保证顺序，
   * 顺序错了 evidenceRef 的偏移量就全部对到别的章上去。
   */
  it("章节按文件名排序，不跟着 list 的返回顺序走", async () => {
    seed({}, ["一", "二", "三"]);
    listObjectKeys.mockResolvedValue([
      { key: "tianwang/sources/demo/analysis-book/chapters/0003.md", size: 3 },
      { key: "tianwang/sources/demo/analysis-book/chapters/0001.md", size: 3 },
      { key: "tianwang/sources/demo/analysis-book/chapters/0002.md", size: 3 },
    ]);
    await persistDeconstructionRecord(root, SKILL);
    const chapters = uploadSource.mock.calls[0]![0].chapters as Array<{ path: string }>;
    expect(chapters.map((c) => c.path)).toEqual(["chapters/0001.md", "chapters/0002.md", "chapters/0003.md"]);
  });

  it("资产登记只能维持进行中，完成状态由全书验收签发", async () => {
    seed();
    await persistDeconstructionRecord(root, SKILL);
    expect(markDeconstruction).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "demo", status: "in_progress", assetId: "42" }),
    );
  });

  it("数专家团并写进书目 —— 「已拆解 · 22 位专家」要有依据", async () => {
    seed();
    const r = await persistDeconstructionRecord(root, SKILL, async () => 22);
    expect(r.agentCount).toBe(22);
    expect(markDeconstruction).toHaveBeenCalledWith(
      expect.objectContaining({ agentCount: 22, graphId: "demo", sourceBlobKey: "s3://skoob-sources/demo/rev1/" }),
    );
  });

  it("数专家团失败不影响登记（图谱不可用时计数为 0）", async () => {
    seed();
    const r = await persistDeconstructionRecord(root, SKILL, async () => { throw new Error("neo4j down"); });
    expect(r.agentCount).toBe(0);
    expect(r.assetId).toBe("42");
  });

  it("先传母本再登记 —— 否则会留下指向不存在对象的记录", async () => {
    seed();
    const order: string[] = [];
    uploadSource.mockImplementation(async () => { order.push("upload"); return { blobKey: "k", chapters: 1, digests: {} }; });
    registerAsset.mockImplementation(async () => { order.push("register"); return { id: "1" }; });
    await persistDeconstructionRecord(root, SKILL);
    expect(order).toEqual(["upload", "register"]);
  });

  it("默认 private —— 拆完是自己的，公开与否是用户的下一步动作", async () => {
    seed();
    await persistDeconstructionRecord(root, SKILL);
    expect(registerAsset.mock.calls[0]![0].visibility).toBe("private");
  });

  it("两个存储都没配 → 直接返回，什么都不读", async () => {
    seed();
    assetEnabled.mockReturnValue(false); sourceEnabled.mockReturnValue(false);
    const r = await persistDeconstructionRecord(root, SKILL);
    // 只断言关心的字段：返回值还带着验收师要用的分母（章数/卷数/应有档案数）。
    expect(r).toMatchObject({ assetId: null, blobKey: null, chapters: 0, agentCount: 0 });
    expect(uploadSource).not.toHaveBeenCalled();
    expect(registerAsset).not.toHaveBeenCalled();
  });

  it("只配了资产库 → 照常登记，blobKey 为空", async () => {
    seed();
    sourceEnabled.mockReturnValue(false);
    const r = await persistDeconstructionRecord(root, SKILL);
    expect(r.assetId).toBe("42");
    expect(r.blobKey).toBeNull();
    expect(registerAsset.mock.calls[0]![0]).not.toHaveProperty("blobKey");
  });

  it("对象存储里没有母本章节 → 跳过上传，资产照样登记", async () => {
    seed({}, []);
    const r = await persistDeconstructionRecord(root, SKILL);
    expect(uploadSource).not.toHaveBeenCalled();
    expect(r.assetId).toBe("42");
    expect(r.chapters).toBe(0);
  });

  /*
   * 母本位置不再看 novel-skill.json 里的 bookPath —— 那是**写书**的约定
   * （`books/<id>/chapters`），而拆书的章节在 analysis-book 下。
   * 按 bookPath 找的后果：一本 1440 章的书一章都传不上去，
   * 日志只说「母本 0 章」，看不出是找错了地方。
   */
  it("bookPath 指到别处也不影响 —— 章节只按 sourceId 从 analysis-book 取", async () => {
    seed({ bookPath: "books/demo" });
    const r = await persistDeconstructionRecord(root, SKILL);
    expect(uploadSource).toHaveBeenCalledOnce();
    expect(r.chapters).toBe(2);
  });

  it("母本上传失败不阻断登记 —— 拆书已经成功了", async () => {
    seed();
    uploadSource.mockRejectedValue(new Error("S3 down"));
    const r = await persistDeconstructionRecord(root, SKILL);
    expect(r.assetId).toBe("42");
    expect(r.blobKey).toBeNull();
  });

  it("资产登记失败也不抛 —— 账本可以补", async () => {
    seed();
    registerAsset.mockRejectedValue(new Error("DB down"));
    await expect(persistDeconstructionRecord(root, SKILL)).resolves.toMatchObject({ assetId: null });
  });

  it("不是拆书产物（无 sourceBookId）→ 跳过", async () => {
    readCapabilityFile.mockResolvedValue(JSON.stringify({ id: SKILL.id, name: "x" }));
    const r = await persistDeconstructionRecord(root, SKILL);
    expect(r.assetId).toBeNull();
    expect(registerAsset).not.toHaveBeenCalled();
  });

  it("库里没有这份产物 → 跳过，不抛", async () => {
    await expect(persistDeconstructionRecord(root, SKILL)).resolves.toMatchObject({
      assetId: null, blobKey: null, chapters: 0, agentCount: 0,
    });
  });
});
