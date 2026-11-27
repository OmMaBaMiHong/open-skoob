/**
 * 用户：身份从 sub2api 同步，业务形态我们自己管。
 *
 * 替代 `.skoob/client-auth.json` + `.skoob/user-agent.json` —— 那是**把单用户
 * 假设写死在文件里**：各一份，换个人登录就串了（实测：登录的是
 * admin@example.com，化身的 owner 却是 browseruser5@example.com）。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import {
  syncUserFromSub2api, readUser, listUsers, updateUserProfile, evaluateMembership,
  upsertUserAvatar, readUserAvatar, type AppUser,
  bindUserAssistantToBook, listBookParticipantAvatars, setUserAssistantProfileExtraKey,
} from "../db/user-store.js";
import { canSpectateBook } from "../db/book-store.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

const IDENTITY = { id: 1, email: "a@example.com", username: "阿七", role: "user" };

describeDb("从 sub2api 同步身份", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("app-user"); }, 60_000);
  beforeEach(async () => { await pg.truncateAll(); });
  afterAll(async () => { if (pg) await pg.cleanup(); });

  it("首次登录建档，再次登录更新", async () => {
    await syncUserFromSub2api(IDENTITY);
    await syncUserFromSub2api({ ...IDENTITY, username: "改了名" });
    const users = await listUsers();
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ id: "1", username: "改了名", email: "a@example.com" });
  });

  it("**不复制余额、并发这些** —— 钱的事抄一份就会漂", async () => {
    await syncUserFromSub2api({ ...IDENTITY, ...{ balance: 979.4, concurrency: 5 } as never });
    const user = await readUser("1");
    expect(Object.keys(user ?? {})).not.toContain("balance");
    expect(Object.keys(user ?? {})).not.toContain("concurrency");
  });

  it("同步**不能冲掉**用户在焚决里改的昵称与偏好", async () => {
    await syncUserFromSub2api(IDENTITY);
    await updateUserProfile("1", { displayName: "夜航船", preferences: { lang: "zh" } });
    await syncUserFromSub2api({ ...IDENTITY, username: "sub2api改的" });
    const user = await readUser("1");
    expect(user).toMatchObject({ username: "sub2api改的", displayName: "夜航船" });
    expect(user?.preferences).toEqual({ lang: "zh" });
  });

  it("这次没带会员信息 → 保留上一次的，别把「没查」写成「不是会员」", async () => {
    await syncUserFromSub2api(IDENTITY, { isMember: true, plan: "月卡", expiresAt: "2027-01-01T00:00:00Z" });
    await syncUserFromSub2api(IDENTITY);                 // 只刷身份
    const user = await readUser("1");
    expect(user).toMatchObject({ isMember: true, memberPlan: "月卡" });
  });

  it("头像/来源这次没带就保留已有的，别写成「用户没有头像」", async () => {
    await syncUserFromSub2api({ ...IDENTITY, avatarUrl: "https://x/a.png", authSource: "oauth" });
    await syncUserFromSub2api(IDENTITY);          // 这次 sub2api 没返回头像
    expect(await readUser("1")).toMatchObject({ avatarUrl: "https://x/a.png", authSource: "oauth" });
  });

  it("缺 id 直接拒 —— 没有主人的用户记录是脏数据", async () => {
    await expect(syncUserFromSub2api({ id: "" })).rejects.toThrow(/缺少 id/u);
  });
});

describe("会员判定（读镜像，不打 sub2api）", () => {
  const base: AppUser = {
    id: "1", email: "", username: "", role: "user",
    isMember: true, memberPlan: "月卡",
    memberExpiresAt: "2027-01-01T00:00:00.000Z",
    memberSyncedAt: "2026-09-06T00:00:00.000Z",
    displayName: "", preferences: {},
    firstSeenAt: "2026-01-01T00:00:00.000Z", lastSeenAt: "2026-09-06T00:00:00.000Z",
  };
  const now = new Date("2026-09-06T00:05:00.000Z");

  it("标了会员且没到期 → 是会员", () => {
    expect(evaluateMembership(base, now)).toEqual({ isMember: true, stale: false });
  });

  it("到期了就不是 —— 宁可让人多点一次刷新，也不让过期会员一直用", () => {
    expect(evaluateMembership({ ...base, memberExpiresAt: "2026-01-01T00:00:00.000Z" }, now).isMember)
      .toBe(false);
  });

  it("镜像太旧标 stale，但**判定仍按镜像走** —— 否则每次门禁都是一次网络调用", () => {
    const old = { ...base, memberSyncedAt: "2026-09-05T00:00:00.000Z" };
    expect(evaluateMembership(old, now)).toEqual({ isMember: true, stale: true });
  });

  it("没这个人 → 不是会员，且标 stale", () => {
    expect(evaluateMembership(null, now)).toEqual({ isMember: false, stale: true });
  });
});

describeDb("个人助手独立存储", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("app-user"); }, 60_000);
  beforeEach(async () => { await pg.truncateAll(); await syncUserFromSub2api(IDENTITY); });
  afterAll(async () => { if (pg) await pg.cleanup(); });

  it("建 → 读回", async () => {
    await upsertUserAvatar({ userId: "1", name: "夜航船", persona: "好奇、果断", plotWeight: 60 });
    expect(await readUserAvatar("1")).toMatchObject({
      userId: "1", name: "夜航船", persona: "好奇、果断", plotWeight: 60,
    });
  });

  it("**一人只能有一个化身** —— 改名不留孤儿卡", async () => {
    await upsertUserAvatar({ userId: "1", name: "旧名字" });
    await upsertUserAvatar({ userId: "1", name: "新名字" });
    const avatar = await readUserAvatar("1");
    expect(avatar?.name).toBe("新名字");
    // 旧的那条必须没了：唯一键是 (origin,name)，不清就成了两个化身，
    // 剧场里两个都会上场。
    const { listAgents } = await import("../db/agent-store.js");
    const all = await listAgents({ origin: "user-avatar", limit: 50 });
    expect(all).toHaveLength(0);
    expect((await pg.pool.query("SELECT count(*)::int AS n FROM user_assistant WHERE owner_user_id='1'")).rows[0].n).toBe(1);
  });

  /*
   * 两个「头像」不是一回事：
   *   app_user.avatar_url          这个**人**的账号头像（真人的图）
   *   agent(origin='user-avatar')  这个人在故事里的**化身**（能说话的智能体）
   * 前者是账号资料，后者是剧场里的一个角色。混成一个，改账号头像就会把
   * 剧场里的角色也改掉。
   */
  it("账号头像与故事化身互不影响", async () => {
    await updateUserProfile("1", { avatarUrl: "https://x/me.png", displayName: "我" });
    await upsertUserAvatar({ userId: "1", name: "夜航船", persona: "好奇" });
    expect((await readUser("1"))?.avatarUrl).toBe("https://x/me.png");
    expect((await readUserAvatar("1"))?.name).toBe("夜航船");
    // 改化身不动账号头像
    await upsertUserAvatar({ userId: "1", name: "另一个化身" });
    expect((await readUser("1"))?.avatarUrl).toBe("https://x/me.png");
    expect((await readUser("1"))?.displayName).toBe("我");
  });

  it("两个人各有各的化身，互不影响", async () => {
    await syncUserFromSub2api({ ...IDENTITY, id: 2, email: "b@example.com" });
    await upsertUserAvatar({ userId: "1", name: "甲的化身" });
    await upsertUserAvatar({ userId: "2", name: "乙的化身" });
    expect((await readUserAvatar("1"))?.name).toBe("甲的化身");
    expect((await readUserAvatar("2"))?.name).toBe("乙的化身");
  });

  it("没有主人的化身建不出来", async () => {
    await expect(upsertUserAvatar({ userId: "", name: "野化身" })).rejects.toThrow(/主人/u);
    await expect(upsertUserAvatar({ userId: "1", name: "  " })).rejects.toThrow(/名字/u);
  });
});

/*
 * 2026-10-01 口径：个人智能体参与创作、会成长，和书中角色同等待遇。
 * 见 docs/plans/2026-10-01-personal-agent-and-co-creation.md。
 */
describeDb("个人智能体在场与成长", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("app-user-growth"); }, 60_000);
  beforeEach(async () => {
    await pg.truncateAll();
    await syncUserFromSub2api(IDENTITY);
    await syncUserFromSub2api({ ...IDENTITY, id: 2, email: "b@example.com" });
    await syncUserFromSub2api({ ...IDENTITY, id: 3, email: "c@example.com" });
    await pg.pool.query("INSERT INTO book(slug,title,config,owner_user_id) VALUES('growth-book','成长测试书','{}','1')");
  });
  afterAll(async () => { if (pg) await pg.cleanup(); });

  it("在场 = 书主化身 + 绑定进来的化身；关掉的不在场", async () => {
    await upsertUserAvatar({ userId: "1", name: "书主化身" });
    await upsertUserAvatar({ userId: "2", name: "共创者化身" });
    await upsertUserAvatar({ userId: "3", name: "关掉的化身", enabled: false });
    await bindUserAssistantToBook("2", "growth-book");
    await bindUserAssistantToBook("3", "growth-book");
    // 书主自己也绑定过：不能出现两次
    await bindUserAssistantToBook("1", "growth-book");
    const names = (await listBookParticipantAvatars("growth-book")).map(a => a.name).sort();
    expect(names).toEqual(["共创者化身", "书主化身"].sort());
  });

  it("成长沉淀跨保存不丢：用户改画像不会冲掉记忆", async () => {
    await upsertUserAvatar({ userId: "1", name: "夜航船", persona: "好奇" });
    const { uid } = (await readUserAvatar("1"))!;
    await setUserAssistantProfileExtraKey(uid, "memoryDigest", { runIds: ["r1"] });
    await upsertUserAvatar({ userId: "1", name: "夜航船", persona: "好奇、果断" });
    const avatar = await readUserAvatar("1");
    expect(avatar?.persona).toBe("好奇、果断");
    expect(avatar?.profileExtra.memoryDigest).toEqual({ runIds: ["r1"] });
  });

  it("围观判定看 user_assistant_book（071 之后化身不在 agent_book）", async () => {
    await upsertUserAvatar({ userId: "2", name: "共创者化身" });
    expect(await canSpectateBook("growth-book", "2")).toBe(false);
    await bindUserAssistantToBook("2", "growth-book");
    expect(await canSpectateBook("growth-book", "2")).toBe(true);
    // 关掉化身 = 暂时不在场，围观资格跟着没
    await upsertUserAvatar({ userId: "2", name: "共创者化身", enabled: false });
    expect(await canSpectateBook("growth-book", "2")).toBe(false);
    expect(await canSpectateBook("growth-book", "1")).toBe(true);
  });
});
