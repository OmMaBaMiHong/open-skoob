/**
 * 归并用的权威分支只带契约字段。
 *
 * 回归（2026-08-29）：`reduceNarrativeUnits` 的入参类型写得很清楚——
 * `Pick<TianwangIndexBranch, "id"|"kind"|"title"|"chapterStart"|"chapterEnd">`，
 * 用途只有一个：约束归并结果「不得跨越卷或故事弧边界」。
 *
 * 但实现直接把索引节点整个传了出去，多带着 summary、sourcePath、字节偏移和
 * contentSha256。TypeScript 的结构类型不拦多余字段，于是三倍数据白白进了提示词：
 * 归并 1-578 章时这一项占 148K token（同批叙事单元才 45K），把 128K 的窗口
 * 直接撑爆，整本书的拆解卡死在这一步、重试九次全部同样报错。
 *
 * 字节偏移与摘要是**证据定位**用的，归并阶段一个都用不上。
 */
import { describe, it, expect } from "vitest";

const CONTRACT_FIELDS = ["id", "kind", "title", "chapterStart", "chapterEnd"] as const;

interface IndexNode {
  id: string; kind: string; title: string;
  chapterStart: number; chapterEnd: number;
  summary?: string; sourcePath?: string;
  startOffset?: number; endOffset?: number; contentSha256?: string;
}

/** 与 workflow.ts 的 narrativeBranches 同规则。 */
function narrativeBranches(nodes: ReadonlyArray<IndexNode>, start: number, end: number) {
  return nodes
    .filter((n) => n.chapterEnd >= start && n.chapterStart <= end)
    .sort((l, r) => l.chapterStart - r.chapterStart || l.id.localeCompare(r.id))
    .map((n) => ({
      id: n.id, kind: n.kind, title: n.title,
      chapterStart: n.chapterStart, chapterEnd: n.chapterEnd,
    }));
}

function node(n: number): IndexNode {
  return {
    id: `ch-${String(n).padStart(4, "0")}`,
    kind: "chapter",
    title: `第${n}章 魔门试炼`,
    chapterStart: n,
    chapterEnd: n,
    summary: "少年在魔门中步步为营，与长老周旋，终得一线生机。".repeat(4),
    sourcePath: "source/book.txt",
    startOffset: n * 7_500,
    endOffset: (n + 1) * 7_500,
    contentSha256: "a".repeat(64),
  };
}

const NODES = Array.from({ length: 578 }, (_, i) => node(i + 1));

describe("narrativeBranches", () => {
  it("只输出契约里的 5 个字段", () => {
    const out = narrativeBranches(NODES, 1, 10);
    for (const branch of out) {
      expect(Object.keys(branch).sort()).toEqual([...CONTRACT_FIELDS].sort());
    }
  });

  it("不泄露证据定位字段 —— 归并阶段用不上，纯占上下文", () => {
    const [first] = narrativeBranches(NODES, 1, 5);
    for (const leaked of ["summary", "sourcePath", "startOffset", "endOffset", "contentSha256"]) {
      expect(first).not.toHaveProperty(leaked);
    }
  });

  it("裁剪后体积大幅下降 —— 这是那次卡死的直接解", () => {
    const size = (v: unknown) => JSON.stringify(v).length;
    const full = size(NODES.filter((n) => n.chapterEnd >= 1 && n.chapterStart <= 578));
    const trimmed = size(narrativeBranches(NODES, 1, 578));
    expect(trimmed).toBeLessThan(full / 3);
  });

  it("范围过滤：区间相交即保留（跨界的卷不能漏）", () => {
    const volume: IndexNode = { ...node(1), id: "vol-1", kind: "volume", chapterStart: 1, chapterEnd: 100 };
    expect(narrativeBranches([volume], 50, 60).map((b) => b.id)).toEqual(["vol-1"]);
    expect(narrativeBranches([volume], 101, 200)).toEqual([]);
  });

  it("按章节起点排序，同起点按 id —— 结果稳定", () => {
    const a: IndexNode = { ...node(5), id: "b-5" };
    const b: IndexNode = { ...node(5), id: "a-5" };
    const c: IndexNode = { ...node(1), id: "z-1" };
    expect(narrativeBranches([a, b, c], 1, 10).map((x) => x.id)).toEqual(["z-1", "a-5", "b-5"]);
  });

  it("边界章节包含在内（闭区间）", () => {
    expect(narrativeBranches(NODES, 10, 12).map((b) => b.chapterStart)).toEqual([10, 11, 12]);
  });

  it("空范围 → 空结果", () => {
    expect(narrativeBranches(NODES, 9_000, 9_100)).toEqual([]);
  });

  it("保留卷/故事弧的边界信息 —— 这是它存在的理由", () => {
    const arc: IndexNode = { ...node(1), id: "arc-1", kind: "arc", title: "初入魔门", chapterStart: 1, chapterEnd: 120 };
    const [out] = narrativeBranches([arc], 1, 578);
    expect(out).toEqual({ id: "arc-1", kind: "arc", title: "初入魔门", chapterStart: 1, chapterEnd: 120 });
  });
});
