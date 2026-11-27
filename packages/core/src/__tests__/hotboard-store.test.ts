/**
 * 热榜存储的四条真相：
 *   1. 落一次封榜的同时把老快照裁掉 —— 一条语句，中间崩了不会无限堆积；
 *   2. 「每个平台最近一次」是 DISTINCT ON，不是把全表拉回来在 JS 里挑；
 *   3. 平台订阅**没记录 = 默认开**，只存显式改过的；
 *   4. `boardIds: []` 是「一个都不要」，不是「不限平台」—— 老实现把这两者
 *      合并了，于是「取消订阅全部平台」会静默变成「查全部平台」。
 *
 * 需要 SKOOB_DATABASE_URL；没配就整体跳过。
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import {
  saveHotboardSnapshot, latestHotboardSnapshots, recentHotboardSnapshots,
  listKeywordBoards, createKeywordBoard, updateKeywordBoard, deleteKeywordBoard,
  listHotboardSubscriptions, setHotboardSubscription,
} from "../db/hotboard-store.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;

let pg: PgCatalogSchema;
beforeAll(async () => { if (hasCatalogDatabase) pg = await createPgCatalogSchema("hotboard"); }, 60_000);
beforeEach(async () => { if (hasCatalogDatabase) await pg.truncateAll(); });
afterAll(async () => { if (hasCatalogDatabase) await pg.cleanup(); });

const snap = (boardId: string, hour: number, titles: string[]) => ({
  boardId,
  capturedAt: `2026-08-23T0${hour}:00:00.000Z`,
  status: "success",
  items: titles.map((title) => ({ title, url: `https://x/${title}` })),
});

describeDb("封榜快照", () => {
  it("preserves one daily observation for two-week trend comparison despite frequent collection", async () => {
    for (let day=1;day<=14;day++) await saveHotboardSnapshot({boardId:"history",capturedAt:`2026-09-${String(day).padStart(2,"0")}T12:00:00Z`,status:"success",items:[{title:"样本"}]},2);
    const history=await recentHotboardSnapshots(["history"]);
    expect(new Set(history.map(s=>s.capturedAt.slice(0,10))).size).toBe(14);
    await saveHotboardSnapshot({boardId:"history",capturedAt:"2026-10-14T12:00:00Z",status:"success",items:[{title:"新样本"}]},2);
    expect(await recentHotboardSnapshots(["history"])).toHaveLength(2);
  });
  it("按平台裁到 retain 条，超出的老快照删掉", async () => {
    for (const h of [1, 2, 3]) await saveHotboardSnapshot(snap("weibo", h, [`第${h}轮`]), 2);
    const all = await recentHotboardSnapshots(["weibo"]);
    expect(all).toHaveLength(2);
    // 新的在前，被裁掉的是最老那条
    expect(all.map((s) => s.capturedAt)).toEqual([
      "2026-08-23T03:00:00.000Z", "2026-08-23T02:00:00.000Z",
    ].map((t) => new Date(t).toISOString()));
  });

  it("裁剪只影响自己那个平台", async () => {
    for (const h of [1, 2, 3]) await saveHotboardSnapshot(snap("weibo", h, ["甲"]), 1);
    await saveHotboardSnapshot(snap("zhihu", 1, ["乙"]), 1);
    expect(await recentHotboardSnapshots(["weibo"])).toHaveLength(1);
    expect(await recentHotboardSnapshots(["zhihu"])).toHaveLength(1);
  });

  it("每个平台只回最近一次", async () => {
    for (const h of [1, 2]) await saveHotboardSnapshot(snap("weibo", h, [`w${h}`]), 10);
    await saveHotboardSnapshot(snap("zhihu", 1, ["z1"]), 10);
    const latest = await latestHotboardSnapshots();
    expect(latest).toHaveLength(2);
    expect(latest.find((s) => s.boardId === "weibo")?.items[0]).toMatchObject({ title: "w2" });
    expect((await latestHotboardSnapshots({ boardIds: ["weibo"], summary: true }))).toEqual([
      expect.objectContaining({ boardId: "weibo", sampleCount: 1, items: [] }),
    ]);
    expect(await latestHotboardSnapshots({ boardIds: [] })).toEqual([]);
    expect((await latestHotboardSnapshots({ boardIds: ["weibo"] }))[0]?.items[0]).toMatchObject({ title: "w2" });
  });

  it("boardIds 空数组 = 一个都不要（不是不限平台）", async () => {
    await saveHotboardSnapshot(snap("weibo", 1, ["甲"]), 10);
    expect(await recentHotboardSnapshots([])).toEqual([]);
    expect(await recentHotboardSnapshots()).toHaveLength(1);
  });
});

describeDb("关键词订阅榜", () => {
  it("建、改、删", async () => {
    const created = await createKeywordBoard({ id: "b1", name: "灵气复苏线", keywords: ["灵气复苏", "修仙"], enabled: true });
    expect(created.keywords).toEqual(["灵气复苏", "修仙"]);
    const updated = await updateKeywordBoard({ id: "b1", name: "改名", keywords: ["灵气复苏"], enabled: false });
    expect(updated).toMatchObject({ id: "b1", name: "改名", enabled: false });
    expect(await listKeywordBoards()).toHaveLength(1);
    expect(await deleteKeywordBoard("b1")).toBe(true);
    // 删第二次要回 false —— 路由靠它报 404
    expect(await deleteKeywordBoard("b1")).toBe(false);
    expect(await listKeywordBoards()).toHaveLength(0);
  });

  it("改不存在的榜回 null，**不留下孤儿行**", async () => {
    // 老实现是 upsert 后比对 id 报 404，可那行已经建出来了 —— 库里留一个
    // 谁也看不见的榜，还告诉调用方「没找到」。
    expect(await updateKeywordBoard({ id: "ghost", name: "x", keywords: ["k"], enabled: true })).toBeNull();
    expect(await listKeywordBoards()).toHaveLength(0);
  });

  it("改名不动 createdAt（列表按创建时间排，改一次名不该窜到最前）", async () => {
    const created = await createKeywordBoard({ id: "b1", name: "原名", keywords: [], enabled: true });
    const updated = await updateKeywordBoard({ id: "b1", name: "新名", keywords: [], enabled: true });
    expect(updated?.createdAt).toBe(created.createdAt);
    expect((updated?.updatedAt ?? "") >= created.updatedAt).toBe(true);
  });
});

describeDb("平台订阅", () => {
  it("没记录 = 默认开，只存显式改过的", async () => {
    const before = await listHotboardSubscriptions(["weibo", "zhihu"]);
    expect(before.every((s) => s.enabled)).toBe(true);

    await setHotboardSubscription("weibo", false);
    const after = new Map((await listHotboardSubscriptions(["weibo", "zhihu"])).map((s) => [s.boardId, s.enabled]));
    expect(after.get("weibo")).toBe(false);
    expect(after.get("zhihu")).toBe(true);

    // 不传 boardIds 时只回**显式记录过**的那些
    expect((await listHotboardSubscriptions()).map((s) => s.boardId)).toEqual(["weibo"]);
  });

  it("反复开关不会写出第二行", async () => {
    await setHotboardSubscription("weibo", false);
    await setHotboardSubscription("weibo", true);
    expect(await listHotboardSubscriptions()).toEqual([{ boardId: "weibo", enabled: true }]);
  });
});
