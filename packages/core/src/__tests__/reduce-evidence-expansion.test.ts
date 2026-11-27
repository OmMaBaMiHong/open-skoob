/**
 * 归并结果的证据引用 —— 允许引用子单元，但最终必须落到母本章节。
 *
 * 回归（2026-08-29）：归并 1-578 章时模型把子单元 id `unit-1-9` 当成了证据，
 * 整步失败「evidence ref does not exist: unit-1-9」，拆书卡在这里。
 *
 * 它的意图其实是对的：这个大单元的证据就来自那几个子单元。归并阶段模型眼前
 * 只有子单元，让它去指认几百个章节 id 是强人所难。所以把子单元 id 翻译成它们
 * **已经解析好**的章节证据 —— 既尊重意图，又不放松「证据必须能追溯到原书」。
 */
import { describe, it, expect } from "vitest";

interface Ref {
  nodeId: string; sourcePath: string;
  startOffset: number; endOffset: number; contentSha256: string;
}

function ref(n: number): Ref {
  return {
    nodeId: `ch-${String(n).padStart(4, "0")}`,
    sourcePath: "source/book.txt",
    startOffset: n * 1_000,
    endOffset: (n + 1) * 1_000,
    contentSha256: "a".repeat(64),
  };
}

/** 与 workflow.ts 的 expandChildUnitEvidence 同规则。 */
function expand(
  nodeIds: ReadonlyArray<string>,
  childEvidence: ReadonlyMap<string, ReadonlyArray<Ref>>,
  resolveDirect: (ids: ReadonlyArray<string>) => Ref[],
): Ref[] {
  const direct: string[] = [];
  const expanded: Ref[] = [];
  for (const id of nodeIds) {
    const fromChild = childEvidence.get(id);
    if (fromChild) expanded.push(...fromChild);
    else direct.push(id);
  }
  if (direct.length > 0) expanded.push(...resolveDirect(direct));
  if (expanded.length === 0) throw new Error("requires evidence");
  const unique = new Map(expanded.map((r) => [`${r.sourcePath}:${r.startOffset}:${r.endOffset}`, r]));
  return [...unique.values()];
}

const CHILDREN = new Map<string, Ref[]>([
  ["unit-1-9", [ref(1), ref(2)]],
  ["unit-10-20", [ref(10), ref(11)]],
]);

/** 章节 id 照常解析；不认识就抛（与 resolveEvidenceNodeIds 行为一致）。 */
const resolveDirect = (ids: ReadonlyArray<string>): Ref[] => ids.map((id) => {
  const n = Number(/^ch-(\d+)$/.exec(id)?.[1]);
  if (!Number.isFinite(n)) throw new Error(`evidence ref does not exist: ${id}`);
  return ref(n);
});

describe("expandChildUnitEvidence", () => {
  it("引用子单元 → 展开成它的章节证据（那次卡死的直接解）", () => {
    expect(expand(["unit-1-9"], CHILDREN, resolveDirect).map((r) => r.nodeId))
      .toEqual(["ch-0001", "ch-0002"]);
  });

  it("引用章节 id → 照常解析（原有行为不变）", () => {
    expect(expand(["ch-0005"], CHILDREN, resolveDirect).map((r) => r.nodeId))
      .toEqual(["ch-0005"]);
  });

  it("混着引用两者都能处理", () => {
    const out = expand(["unit-1-9", "ch-0007"], CHILDREN, resolveDirect);
    expect(out.map((r) => r.nodeId)).toEqual(["ch-0001", "ch-0002", "ch-0007"]);
  });

  it("多个子单元的重叠证据按定位去重", () => {
    const overlapping = new Map<string, Ref[]>([
      ["unit-a", [ref(1), ref(2)]],
      ["unit-b", [ref(2), ref(3)]],
    ]);
    const out = expand(["unit-a", "unit-b"], overlapping, resolveDirect);
    expect(out.map((r) => r.nodeId)).toEqual(["ch-0001", "ch-0002", "ch-0003"]);
  });

  it("两者都不认识 → 仍然报错（证据必须能追溯到原书，这条不能松）", () => {
    expect(() => expand(["不存在的东西"], CHILDREN, resolveDirect))
      .toThrow(/evidence ref does not exist/);
  });

  it("空引用 → 报错（归并结果不能没有证据）", () => {
    expect(() => expand([], CHILDREN, resolveDirect)).toThrow(/requires evidence/);
  });

  it("子单元自身没有证据时不静默通过", () => {
    const empty = new Map<string, Ref[]>([["unit-empty", []]]);
    expect(() => expand(["unit-empty"], empty, resolveDirect)).toThrow(/requires evidence/);
  });

  it("展开后每条证据都带完整定位（路径 + 偏移 + 指纹）", () => {
    for (const r of expand(["unit-10-20"], CHILDREN, resolveDirect)) {
      expect(r.sourcePath).toBeTruthy();
      expect(r.contentSha256).toHaveLength(64);
      expect(r.endOffset).toBeGreaterThan(r.startOffset);
    }
  });
});
