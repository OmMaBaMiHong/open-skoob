/**
 * 资产所有权 —— 谁能改、能不能重复上传、改了算谁的。
 *
 * 两条产品决策在这里变成硬约束：
 *   1. **别人的东西不能直接改，只能复制一份到自己名下**（fork 模型）；
 *   2. **唯一性资产先到先得**：《无限恐怖》就那一本，两份拆解会分裂图谱。
 * 多样性资产反过来——写世界观有很多角度，同名并存是对的。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

const queryMock = vi.fn();
vi.mock("../db/pool.js", () => ({
  query: (...a: unknown[]) => queryMock(...a),
  getPool: () => ({}),
}));

import {
  canWrite, canPublishBook, forkAsset, snapshotVersion, listVersions,
  submitContribution, BUILTIN_OWNER,
} from "../db/asset-ownership.js";

beforeEach(() => { queryMock.mockReset(); });

describe("canWrite —— 别人的东西不能直接改", () => {
  it("资产不存在 → 放行（这是新建，交给唯一性约束）", async () => {
    queryMock.mockResolvedValue([]);
    await expect(canWrite({ type: "genre", slug: "新流派", userId: "u1" }))
      .resolves.toEqual({ allowed: true });
  });

  it("自己的 → 可以改", async () => {
    queryMock.mockResolvedValue([{ id: "1", creator_user_id: "u1", type: "genre", slug: "x" }]);
    await expect(canWrite({ type: "genre", slug: "x", userId: "u1" }))
      .resolves.toEqual({ allowed: true });
  });

  it("内置的 → 不能改，建议复制一份", async () => {
    queryMock.mockResolvedValue([{ id: "1", creator_user_id: BUILTIN_OWNER, type: "genre", slug: "仙侠" }]);
    const r = await canWrite({ type: "genre", slug: "仙侠", userId: "u1" });
    expect(r.allowed).toBe(false);
    expect(r).toMatchObject({ suggestFork: true });
    expect(r.allowed === false && r.reason).toContain("复制一份");
  });

  it("别人的 → 不能改，建议复制一份", async () => {
    queryMock.mockResolvedValue([{ id: "1", creator_user_id: "someone", type: "genre", slug: "x" }]);
    const r = await canWrite({ type: "genre", slug: "x", userId: "u1" });
    expect(r.allowed).toBe(false);
    expect(r).toMatchObject({ suggestFork: true });
  });

  it("未登录改别人的 → 拒绝，且不建议 fork（先让他登录）", async () => {
    queryMock.mockResolvedValue([{ id: "1", creator_user_id: "someone", type: "genre", slug: "x" }]);
    const r = await canWrite({ type: "genre", slug: "x" });
    expect(r).toMatchObject({ allowed: false, suggestFork: false });
    expect(r.allowed === false && r.reason).toContain("登录");
  });
});

describe("canPublishBook —— 唯一性资产先到先得", () => {
  it("没人传过 → 放行", async () => {
    queryMock.mockResolvedValue([]);
    await expect(canPublishBook("wuxian-kongbu", "u1")).resolves.toEqual({ allowed: true });
  });

  it("自己传过 → 允许更新", async () => {
    queryMock.mockResolvedValue([{ id: "1", creator_user_id: "u1", type: "book", slug: "s", title: "无限恐怖" }]);
    await expect(canPublishBook("s", "u1")).resolves.toEqual({ allowed: true });
  });

  it("别人传过 → 拒绝，且**不**建议 fork（书 fork 会分裂图谱）", async () => {
    queryMock.mockResolvedValue([{ id: "1", creator_user_id: "other", type: "book", slug: "s", title: "无限恐怖" }]);
    const r = await canPublishBook("s", "u1");
    expect(r).toMatchObject({ allowed: false, suggestFork: false });
    expect(r.allowed === false && r.reason).toContain("《无限恐怖》");
    // 拒绝的同时要给出路：用它，或提勘误
    expect(r.allowed === false && r.reason).toMatch(/使用|勘误/);
  });
});

describe("forkAsset", () => {
  it("书不给复制 —— 同一本书拆两遍会分裂图谱", async () => {
    const r = await forkAsset({ type: "book", slug: "s", userId: "u1" });
    expect(r.asset).toBeNull();
    expect(r.error).toContain("分裂图谱");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("找不到原资产 → 明确报错", async () => {
    queryMock.mockResolvedValue([]);
    const r = await forkAsset({ type: "genre", slug: "不存在", userId: "u1" });
    expect(r.asset).toBeNull();
    expect(r.error).toContain("找不到");
  });

  it("复制到自己名下，记 forked_from 并给原资产 +1", async () => {
    queryMock
      .mockResolvedValueOnce([{ id: "7", title: "仙侠", summary: "s", tags: ["t"], graph_id: "g" }])
      .mockResolvedValueOnce([{ id: "9", type: "genre", slug: "仙侠", creator_user_id: "u1" }])
      .mockResolvedValueOnce([]);
    const r = await forkAsset({ type: "genre", slug: "仙侠", userId: "u1", userName: "wade" });
    expect(r.asset).toBeTruthy();

    const insert = queryMock.mock.calls[1]!;
    expect(String(insert[0])).toContain("INSERT INTO asset");
    expect(insert[1]).toContain("u1");
    expect(insert[1]).toContain("7");          // forked_from = 原资产 id

    // 复制出来的默认 private —— 是不是公开是复制者自己的下一步决定
    expect(String(insert[0])).toContain("'private'");

    const bump = queryMock.mock.calls[2]!;
    expect(String(bump[0])).toContain("fork_count = fork_count + 1");
  });
});

describe("版本 —— 改了不能破坏别人的引用", () => {
  it("快照按 (asset_id, version) 唯一，重复写入不报错", async () => {
    queryMock.mockResolvedValue([]);
    await snapshotVersion({ assetId: "1", version: 2, content: { body: "x" }, changelog: "改了目标" });
    const sql = String(queryMock.mock.calls[0]![0]);
    expect(sql).toContain("ON CONFLICT (asset_id, version) DO NOTHING");
    expect(queryMock.mock.calls[0]![1]).toEqual(["1", 2, JSON.stringify({ body: "x" }), "改了目标", null]);
  });

  it("版本倒序列出，最新在前", async () => {
    queryMock.mockResolvedValue([
      { version: 3, changelog: "c", created_by: "u1", created_at: new Date("2026-08-29T00:00:00Z") },
    ]);
    const rows = await listVersions("1");
    expect(String(queryMock.mock.calls[0]![0])).toContain("ORDER BY version DESC");
    expect(rows[0]).toMatchObject({ version: 3, createdAt: "2026-08-29T00:00:00.000Z" });
  });
});

describe("勘误 —— 唯一性资产的协作通道", () => {
  it("提交后返回 id，供后续审核", async () => {
    queryMock.mockResolvedValue([{ id: "5" }]);
    const id = await submitContribution({
      assetId: "1", contributor: "u2", kind: "correction",
      payload: { assetId: "char-zhengzha", field: "goal", suggested: "…" },
    });
    expect(id).toBe("5");
    expect(String(queryMock.mock.calls[0]![0])).toContain("INSERT INTO asset_contribution");
  });
});
