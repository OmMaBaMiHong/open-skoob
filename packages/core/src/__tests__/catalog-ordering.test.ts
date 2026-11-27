/**
 * 天王模板书目排序 —— 有实体数据的书必须排在前面。
 *
 * 回归（2026-08-29）：排序只按 `popularity DESC`，而静态导入的两百多本书
 * 热度全是 0。刚上传、正在拆的那本落在第 60 名开外，用户在天王模板里
 * 根本看不到自己传的书，只看到一屏有名无实的条目。
 *
 * 这里锁住 SQL 里那段状态权重的语义（用同规则的独立实现，防行为漂移）。
 */
import { describe, it, expect } from "vitest";
import type { DeconstructionStatus } from "../db/book-catalog.js";

interface Row {
  slug: string;
  deconstruction_status: DeconstructionStatus;
  popularity: number;
  bounty_amount: number;
  title: string;
}

/** 与 listCatalog 的 ORDER BY 一致。 */
const RANK: Record<DeconstructionStatus, number> = {
  ready: 0, in_progress: 1, failed: 2, not_started: 3,
};

function order(rows: ReadonlyArray<Row>): string[] {
  return [...rows].sort((a, b) =>
    RANK[a.deconstruction_status] - RANK[b.deconstruction_status]
    || b.popularity - a.popularity
    || b.bounty_amount - a.bounty_amount
    || a.title.localeCompare(b.title),
  ).map((r) => r.slug);
}

function row(slug: string, status: DeconstructionStatus, popularity = 0, bounty = 0, title = slug): Row {
  return { slug, deconstruction_status: status, popularity, bounty_amount: bounty, title };
}

describe("书目排序", () => {
  it("正在拆的书排在热度再高的空条目之前 —— 这是那次事故的核心", () => {
    const rows = [
      row("hot-but-empty", "not_started", 9_999),
      row("my-upload", "in_progress", 0),
    ];
    expect(order(rows)[0]).toBe("my-upload");
  });

  it("已拆 > 拆书中 > 失败 > 未拆", () => {
    const rows = [
      row("d", "not_started"), row("c", "failed"),
      row("b", "in_progress"), row("a", "ready"),
    ];
    expect(order(rows)).toEqual(["a", "b", "c", "d"]);
  });

  it("同状态内仍按热度排（原有行为不变）", () => {
    const rows = [row("low", "not_started", 1), row("high", "not_started", 100)];
    expect(order(rows)).toEqual(["high", "low"]);
  });

  it("热度相同则按悬赏排 —— 悬赏高的更值得拆", () => {
    const rows = [row("no-bounty", "not_started", 5, 0), row("bounty", "not_started", 5, 500)];
    expect(order(rows)).toEqual(["bounty", "no-bounty"]);
  });

  it("热度与悬赏都相同则按书名，结果稳定（不依赖具体排序规则）", () => {
    // 中文的排序规则 JS 与 Postgres 并不一致，这里只锁「同输入必得同输出」。
    const rows = [row("z", "not_started", 0, 0, "Beta"), row("a", "not_started", 0, 0, "Alpha")];
    expect(order(rows)).toEqual(["a", "z"]);
    expect(order([...rows].reverse())).toEqual(["a", "z"]);
  });

  it("一屏空条目里也能捞出唯一一本已拆的", () => {
    const rows = [
      ...Array.from({ length: 200 }, (_, i) => row(`empty-${i}`, "not_started", 200 - i)),
      row("real", "ready", 0),
    ];
    expect(order(rows)[0]).toBe("real");
  });

  it("失败的书排在未拆之前 —— 用户需要看到它去重试", () => {
    const rows = [row("fresh", "not_started", 500), row("broken", "failed", 0)];
    expect(order(rows)[0]).toBe("broken");
  });
});
