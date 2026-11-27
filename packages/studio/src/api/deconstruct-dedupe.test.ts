/**
 * 拆书防重 —— 同一本母本同时只能有一个任务。
 *
 * 回归（2026-08-29）：实测同一本《苟在初圣魔门当人材》并存出 5 个拆书任务，
 * 进度散落在 1/5/7/41/140 步——每个都在烧钱跑大模型，谁也跑不完。
 *
 * 两个成因都在这里锁住：
 *   1. 书的标识曾另存一份内存 Map，进程重启即失效；
 *   2. 守卫只挡 queued/running，而被 kill 的工作流状态是 failed。
 */
import { describe, it, expect } from "vitest";
import { findActiveDeconstruction } from "./tianwang-runtime.js";

const BOOK = "gou-zai-chu-sheng";
type Cls = { kind?: string; bookId?: string; status?: string } | undefined;

function lookup(map: Record<string, Cls>) {
  return (id: string): Cls => map[id];
}

describe("findActiveDeconstruction", () => {
  it("同书在跑 → 复用", async () => {
    const map = { wf1: { kind: "deconstruction", bookId: BOOK, status: "running" } };
    expect(await findActiveDeconstruction(["wf1"], lookup(map), BOOK)).toBe("wf1");
  });

  it("failed 也算占用 —— 它会被 worker 自动恢复，不能再开一个跟它抢", async () => {
    const map = { wf1: { kind: "deconstruction", bookId: BOOK, status: "failed" } };
    expect(await findActiveDeconstruction(["wf1"], lookup(map), BOOK)).toBe("wf1");
  });

  it("queued 也算占用", async () => {
    const map = { wf1: { kind: "deconstruction", bookId: BOOK, status: "queued" } };
    expect(await findActiveDeconstruction(["wf1"], lookup(map), BOOK)).toBe("wf1");
  });

  it("succeeded → 放行（重拆是合法诉求）", async () => {
    const map = { wf1: { kind: "deconstruction", bookId: BOOK, status: "succeeded" } };
    expect(await findActiveDeconstruction(["wf1"], lookup(map), BOOK)).toBeUndefined();
  });

  it("cancelled → 放行（用户显式放弃了它）", async () => {
    const map = { wf1: { kind: "deconstruction", bookId: BOOK, status: "cancelled" } };
    expect(await findActiveDeconstruction(["wf1"], lookup(map), BOOK)).toBeUndefined();
  });

  it("别的书在跑不影响这本", async () => {
    const map = { wf1: { kind: "deconstruction", bookId: "另一本", status: "running" } };
    expect(await findActiveDeconstruction(["wf1"], lookup(map), BOOK)).toBeUndefined();
  });

  it("写书/建索引的工作流不算拆书占用", async () => {
    const map = {
      wf1: { kind: "creation-loop", bookId: BOOK, status: "running" },
      wf2: { kind: "novel-index", bookId: BOOK, status: "running" },
    };
    expect(await findActiveDeconstruction(["wf1", "wf2"], lookup(map), BOOK)).toBeUndefined();
  });

  it("classify 返回 undefined（无法识别的老工作流）→ 跳过，不炸", async () => {
    const map: Record<string, Cls> = { wf1: undefined };
    expect(await findActiveDeconstruction(["wf1"], lookup(map), BOOK)).toBeUndefined();
  });

  it("混杂一堆工作流时精确命中那一个", async () => {
    const map = {
      done:  { kind: "deconstruction", bookId: BOOK, status: "succeeded" },
      other: { kind: "deconstruction", bookId: "别的书", status: "running" },
      live:  { kind: "deconstruction", bookId: BOOK, status: "failed" },
    };
    expect(await findActiveDeconstruction(["done", "other", "live"], lookup(map), BOOK)).toBe("live");
  });

  it("没有任何工作流 → undefined", async () => {
    expect(await findActiveDeconstruction([], lookup({}), BOOK)).toBeUndefined();
  });
});
