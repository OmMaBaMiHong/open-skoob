/**
 * 偏好与自动创作任务的隔离与并发。
 *
 * 这批数据从前是 .skoob 下三个**全局**文件（factory-config / factory-tasks /
 * tianyan-preset）。全局一份的后果具体是：张三开了自动创作，李四登录后看到
 * 的是张三的任务列表；李四改一下剧情方向，张三正在跑的书跟着换走向。
 *
 * 所以这里钉四件事：
 *   1. 张三看不到李四的偏好和任务；
 *   2. 偏好是**合并**写入，改一个开关不清掉别的；
 *   3. 任务按行更新 —— 两个任务并发跑不会互相抹掉状态（老实现是「整张
 *      列表读出来改一条写回去」，后写回的那次会盖掉先写回的）；
 *   4. 编辑内容和更新状态是两个函数，保存表单不会把 status 冲掉。
 *
 * 需要 SKOOB_DATABASE_URL；缺了整体跳过。
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import {
  readPreference, mergePreference, listPreferences,
  listFactoryTasks, readFactoryTask, createFactoryTask,
  updateFactoryTask, editFactoryTask, deleteFactoryTask,
} from "../db/preference-store.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

beforeAll(async () => { if (hasCatalogDatabase) pg = await createPgCatalogSchema("preference"); }, 60_000);
beforeEach(async () => { if (hasCatalogDatabase) await pg.truncateAll(); });
afterAll(async () => { if (pg) await pg.cleanup(); });

describeDb("用户偏好", () => {
  it("没配过 → 空对象，不是 null（调用方总要展开默认值）", async () => {
    await expect(readPreference("u1", "factory")).resolves.toEqual({});
  });

  it("合并写入：改一个开关不清掉别的", async () => {
    await mergePreference("u1", "factory", { autoTianmo: true, autoConfirm: true });
    await mergePreference("u1", "factory", { autoConfirm: false });
    await expect(readPreference("u1", "factory")).resolves.toEqual({
      autoTianmo: true, autoConfirm: false,
    });
  });

  it("张三看不到李四的偏好", async () => {
    await mergePreference("u1", "factory", { autoTianmo: true });
    await expect(readPreference("u2", "factory")).resolves.toEqual({});
  });

  it("两个域互不干扰 —— 改天衍预配置不动工厂开关", async () => {
    await mergePreference("u1", "factory", { autoTianmo: true });
    await mergePreference("u1", "tianyan", { storyDirection: "悬疑解密" });
    await expect(readPreference("u1", "factory")).resolves.toEqual({ autoTianmo: true });
    await expect(readPreference("u1", "tianyan")).resolves.toEqual({ storyDirection: "悬疑解密" });
  });

  it("按域列举：后台调度靠它回答「谁开了自动创作」", async () => {
    await mergePreference("u1", "factory", { schedule: { enabled: true } });
    await mergePreference("u2", "factory", { schedule: { enabled: false } });
    await mergePreference("u3", "tianyan", { storyDirection: "都市" });

    const owners = await listPreferences<{ schedule?: { enabled?: boolean } }>("factory");
    expect(owners.map((o) => o.userId).sort()).toEqual(["u1", "u2"]);
    expect(owners.filter((o) => o.value.schedule?.enabled === true).map((o) => o.userId)).toEqual(["u1"]);
  });
});

describeDb("自动创作任务", () => {
  const mk = (id: string, userId: string) =>
    createFactoryTask({ id, userId, name: `任务${id}`, genre: "仙侠" });

  it("张三看不到也读不到李四的任务", async () => {
    await mk("t1", "u1");
    expect(await listFactoryTasks("u2")).toEqual([]);
    // id 是可猜的时间戳，不校验主人就等于谁都能跑别人的任务
    await expect(readFactoryTask("u2", "t1")).resolves.toBeNull();
  });

  it("状态按行更新：两个任务并发改，不会互相抹掉", async () => {
    await mk("t1", "u1");
    await mk("t2", "u1");
    await Promise.all([
      updateFactoryTask("u1", "t1", { status: "running" }),
      updateFactoryTask("u1", "t2", { status: "failed", error: "boom" }),
    ]);
    await expect(readFactoryTask("u1", "t1")).resolves.toMatchObject({ status: "running" });
    await expect(readFactoryTask("u1", "t2")).resolves.toMatchObject({ status: "failed", error: "boom" });
  });

  it("只带一个字段的更新不动其他字段", async () => {
    await mk("t1", "u1");
    await updateFactoryTask("u1", "t1", { status: "running", bookId: "book-a" });
    await updateFactoryTask("u1", "t1", { currentStep: "outline" });
    await expect(readFactoryTask("u1", "t1")).resolves.toMatchObject({
      status: "running", bookId: "book-a", currentStep: "outline",
    });
  });

  it("编辑内容不冲掉执行状态", async () => {
    await mk("t1", "u1");
    await updateFactoryTask("u1", "t1", { status: "succeeded", bookId: "book-a" });
    await editFactoryTask("u1", "t1", { name: "改过的名字", genre: "都市" });
    await expect(readFactoryTask("u1", "t1")).resolves.toMatchObject({
      name: "改过的名字", genre: "都市", status: "succeeded", bookId: "book-a",
    });
  });

  it("inspiration / seedId 可以清空（不是「没带就不改」）", async () => {
    await createFactoryTask({ id: "t1", userId: "u1", name: "x", inspiration: "原灵感" });
    await editFactoryTask("u1", "t1", { seedId: "seed-1" });
    await editFactoryTask("u1", "t1", { inspiration: "", seedId: null });
    await expect(readFactoryTask("u1", "t1")).resolves.toMatchObject({ inspiration: "", seedId: null });
  });

  it("删别人的任务：删不掉", async () => {
    await mk("t1", "u1");
    await expect(deleteFactoryTask("u2", "t1")).resolves.toBe(false);
    await expect(deleteFactoryTask("u1", "t1")).resolves.toBe(true);
    expect(await listFactoryTasks("u1")).toEqual([]);
  });

  it("任务必须有主人", async () => {
    await expect(createFactoryTask({ id: "t9", userId: "", name: "无主" }))
      .rejects.toThrow(/主人/u);
  });
});
