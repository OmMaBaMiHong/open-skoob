/**
 * 拆书分享路由测试：poster-data 聚合（属主口）与匿名档案口。
 * 钱与图都不碰——runtime 注入假实现，只验证聚合口径与权限边界。
 */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { closePool, queryStrict, grantReuse } from "@skoob/core/db";
import { createDeconShareRoutes } from "../api/decon-share-routes.js";
import type { StudioTianwangRuntime } from "../api/tianwang-runtime.js";

afterAll(closePool);

const OWNER = `owner-${randomUUID()}`;
const STRANGER = `stranger-${randomUUID()}`;
const SLUG = `share-route-${randomUUID()}`;

const fakeRuntime = {
  listAssetCategories: async () => [
    { kind: "agent", label: "智能体卡", count: 12, group: "产物", hint: "" },
    { kind: "character", label: "角色", count: 8, group: "实体", hint: "" },
    { kind: "outline-reverse", label: "逆向大纲", count: 16, group: "写法", hint: "" },
    { kind: "loop", label: "循环与候选骨架", count: 32, group: "写法", hint: "" },
  ],
  readAssetPage: async (_slug: string, kind: string) => {
    if (kind !== "character") return { items: [], total: 0 };
    return {
      total: 2,
      items: [
        { id: "a1", entityId: "ent-1", name: "魏渊", summary: "大奉军神。", fields: [{ label: "权重", value: "82" }] },
        { id: "a2", entityId: "ent-2", name: "许七安", summary: "主角。", fields: [{ label: "权重", value: "50" }] },
      ],
    };
  },
  readEntityDossier: async (_slug: string, entityId: string) => {
    if (entityId !== "ent-1") return null;
    return {
      id: "ent-1", name: "魏渊", kind: "角色", category: "character", aliases: [],
      summary: "大奉军神。", highlights: [],
      sections: [{ title: "档案", fields: [{ label: "性格", value: "冷面威严，重情重义。" }, { label: "能力", value: "超凡武道修为。" }] }],
      structure: null,
      relations: [{ id: "r1", name: "许七安", kind: "角色", category: "知己", direction: "mutual" as const, labels: [], polarity: "positive", evidence: [], events: [] }],
      chapters: [], chaptersTruncated: false, relationsTruncated: false,
    };
  },
} as unknown as StudioTianwangRuntime;

const app = new Hono();
app.route("/", createDeconShareRoutes({ tianwangRuntime: fakeRuntime }));
const headers = (userId: string) => ({ "Content-Type": "application/json", "X-Skoob-User": userId, Authorization: `Bearer test-${userId}` });

it("does not expose the retired graph token create, revoke or read routes", async () => {
  expect((await app.request("/api/v1/graph-shares", { method: "POST", headers: headers(OWNER), body: JSON.stringify({ graphId: SLUG }) })).status).toBe(404);
  expect((await app.request("/api/v1/graph-shares/old-token", { method: "DELETE", headers: headers(OWNER) })).status).toBe(404);
  expect((await app.request("/api/v1/share/graph/old-token")).status).toBe(404);
  expect((await app.request("/api/v1/share/graph/old-token/dossier?entityId=ent-1")).status).toBe(404);
});

async function seedAsset(): Promise<string> {
  const rows = await queryStrict<{ id: string }>(
    `INSERT INTO asset (type, slug, title, creator_user_id, creator_name, visibility, origin, lifecycle, summary)
     VALUES ('book',$1,'分享路由演练',$2,'演练拆解师','public','deconstructed','ready','摘要。')
     RETURNING id::text AS id`,
    [SLUG, OWNER],
  );
  return rows[0].id;
}

describe("decon share routes (real PostgreSQL)", () => {
  it("aggregates owner poster data, gates strangers, and serves anonymous dossiers", async () => {
    const assetId = await seedAsset();

    /* ── poster-data：未登录 401、外人 403、属主拿到聚合 ── */
    const anon = await app.request(`/api/v1/decon-share/poster-data?slug=${encodeURIComponent(SLUG)}`);
    expect(anon.status).toBe(401);
    const stranger = await app.request(`/api/v1/decon-share/poster-data?slug=${encodeURIComponent(SLUG)}`, { headers: headers(STRANGER) });
    expect(stranger.status).toBe(403);

    const mine = await app.request(`/api/v1/decon-share/poster-data?slug=${encodeURIComponent(SLUG)}`, { headers: headers(OWNER) });
    expect(mine.status).toBe(200);
    const data = await mine.json() as {
      title: string; totalEntities: number;
      stats: Array<{ value: string; label: string }>;
      characters: Array<{ name: string; entityId: string | null }>;
      lead: { name: string; fields: Array<{ label: string }>; relations: Array<{ name: string; category: string }> } | null;
    };
    expect(data.title).toBe("分享路由演练");
    expect(data.totalEntities).toBe(12);
    // 智能体卡 12 + 逆向大纲 16（循环 32 也应入列），tokens 无台账 → 不出现
    expect(data.stats.map((stat) => stat.label)).toContain("张 · 智能体卡");
    expect(data.stats.map((stat) => stat.label)).toContain("条 · 逆向大纲");
    expect(data.stats.some((stat) => stat.label.includes("tokens"))).toBe(false);
    // 角色按权重排序，魏渊领衔；领衔档案全字段 + 关系齐
    expect(data.characters[0]).toMatchObject({ name: "魏渊", entityId: "ent-1" });
    expect(data.lead?.name).toBe("魏渊");
    expect(data.lead?.fields.map((field) => field.label)).toContain("性格");
    expect(data.lead?.relations[0]).toMatchObject({ name: "许七安", category: "知己" });

    /* ── 开链：属主拿到 token，匿名可读全档案，坏 token 拒绝 ── */
    const opened = await app.request("/api/v1/decon-share", {
      method: "POST", headers: headers(OWNER), body: JSON.stringify({ slug: SLUG }),
    });
    expect(opened.status).toBe(200);
    const { token } = await opened.json() as { token: string };
    expect(token).toMatch(/^[0-9a-f]{32}$/);

    const dossierRes = await app.request(`/api/v1/share/decon/${token}/dossier?entityId=ent-1`);
    expect(dossierRes.status).toBe(200);
    const dossier = await dossierRes.json() as { name: string; sections: Array<{ fields: Array<{ label: string }> }>; relations: Array<{ name: string }> };
    expect(dossier.name).toBe("魏渊");
    expect(dossier.sections[0].fields.map((field) => field.label)).toContain("性格");
    expect(dossier.relations[0]?.name).toBe("许七安");

    const missing = await app.request(`/api/v1/share/decon/${token}/dossier?entityId=nobody`);
    expect(missing.status).toBe(404);
    const badToken = await app.request("/api/v1/share/decon/deadbeefdeadbeefdeadbeefdeadbeef/dossier?entityId=ent-1");
    expect(badToken.status).toBe(404);
  });

  it("share tokens do not reveal private or unpaid published content", async () => {
    const slug = `paid-share-${randomUUID()}`;
    const [asset] = await queryStrict<{ id: string }>(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,origin,lifecycle,unlock_price_yuan)
      VALUES('book',$1,'付费模板',$2,'private','deconstructed','ready',2) RETURNING id::text`, [slug, OWNER]);
    const create = () => app.request("/api/v1/decon-share", { method: "POST", headers: headers(OWNER), body: JSON.stringify({ slug }) });
    expect((await create()).status).toBe(409);
    const token = randomUUID().replaceAll("-", "");
    await queryStrict("INSERT INTO decon_share_token(token,asset_id,slug,source) VALUES($1,$2,$3,'deconstruction')", [token, asset.id, slug]);
    await grantReuse({ assetId: Number(asset.id), assetSlug: slug, userId: STRANGER, tradeId: null });
    expect((await app.request("/api/v1/decon-share", { method: "POST", headers: headers(STRANGER), body: JSON.stringify({ slug }) })).status).toBe(404);
    expect((await app.request(`/api/v1/decon-share/poster-data?slug=${slug}`, { headers: headers(STRANGER) })).status).toBe(404);
    expect((await app.request(`/api/v1/share/decon/${token}`, { headers: headers(STRANGER) })).status).toBe(404);
    await queryStrict("UPDATE asset SET visibility='public' WHERE id=$1", [asset.id]);
    expect((await create()).status).toBe(200);
    const meta = await app.request(`/api/v1/share/decon/${token}`);
    expect(meta.status).toBe(200);
    expect(await meta.json()).toMatchObject({ priceYuan: 2, unlocked: false, categories: [] });
    for (const suffix of ["/dossier?entityId=ent-1", "/assets/character", "/presentation/graph"]) {
      expect((await app.request(`/api/v1/share/decon/${token}${suffix}`)).status).toBe(403);
    }
    expect((await app.request(`/api/v1/share/decon/${token}/dossier?entityId=ent-1`, { headers: headers(STRANGER) })).status).toBe(200);
  });

  it("shares a written book: owner opens token, poster data aggregates real rows, anonymous view reads them", async () => {
    const bookId = `book-share-${randomUUID()}`;
    await queryStrict(
      `INSERT INTO book (slug, title, genre, target_chapters, owner_user_id, config)
       VALUES ($1,'作品分享演练','仙侠',500,$2,'{}'::jsonb)`,
      [bookId, OWNER],
    );
    // 两章有字数的正文 + 一章草稿（0 字）——「已完成章节」只算有字的
    for (const [number, words] of [[1, 3200], [2, 2800], [3, 0]] as const) {
      await queryStrict(
        `INSERT INTO book_chapter (book_id, number, title, word_count) VALUES ($1,$2,$3,$4)`,
        [bookId, number, `第${number}章`, words],
      );
    }

    /* ── 开链：未登录 401、外人 403、属主拿到 token ── */
    const anon = await app.request("/api/v1/decon-share/book", { method: "POST", body: JSON.stringify({ bookId }) });
    expect(anon.status).toBe(401);
    const stranger = await app.request("/api/v1/decon-share/book", {
      method: "POST", headers: headers(STRANGER), body: JSON.stringify({ bookId }),
    });
    expect(stranger.status).toBe(403);
    const opened = await app.request("/api/v1/decon-share/book", {
      method: "POST", headers: headers(OWNER), body: JSON.stringify({ bookId }),
    });
    expect(opened.status).toBe(200);
    const { token, path } = await opened.json() as { token: string; path: string };
    expect(path).toBe(`/share/book/${token}`);

    /* ── 海报数据（属主）：章节只数有字的、智能体计数、署名兜底 ── */
    const mine = await app.request(`/api/v1/decon-share/book-poster-data?bookId=${encodeURIComponent(bookId)}`, { headers: headers(OWNER) });
    expect(mine.status).toBe(200);
    const poster = await mine.json() as { title: string; chaptersWritten: number; totalWords: number; agentCount: number; creatorName: string };
    expect(poster.title).toBe("作品分享演练");
    expect(poster.chaptersWritten).toBe(2);
    expect(poster.totalWords).toBe(6000);
    expect(poster.agentCount).toBe(0);
    expect(poster.creatorName).toBe(""); // 测试用户不在 app_user 表：署名兜底为空串

    /* ── 匿名视图：token 即授权；坏 token 拒绝 ── */
    const view = await app.request(`/api/v1/share/book/${token}`);
    expect(view.status).toBe(200);
    const meta = await view.json() as { title: string; chaptersWritten: number; targetChapters: number };
    expect(meta.title).toBe("作品分享演练");
    expect(meta.chaptersWritten).toBe(2);
    expect(meta.targetChapters).toBe(500);
    const bad = await app.request("/api/v1/share/book/deadbeefdeadbeefdeadbeefdeadbeef");
    expect(bad.status).toBe(404);
  });

  it("shares a book and deconstruction with the same slug without crossing owners or views", async () => {
    const slug = `cross-source-share-${randomUUID()}`;
    const bookOwner = STRANGER;
    await queryStrict(
      `INSERT INTO asset (type, slug, title, creator_user_id, visibility, origin, lifecycle, summary)
       VALUES ('book',$1,'同 slug 拆书',$2,'public','deconstructed','ready','拆书摘要')`,
      [slug, OWNER],
    );
    await queryStrict(
      `INSERT INTO book (slug, title, genre, target_chapters, owner_user_id, config)
       VALUES ($1,'同 slug 原创','仙侠',120,$2,'{}'::jsonb)`,
      [slug, bookOwner],
    );

    expect((await app.request("/api/v1/decon-share", {
      method: "POST", headers: headers(bookOwner), body: JSON.stringify({ slug }),
    })).status).toBe(403);
    expect((await app.request("/api/v1/decon-share/book", {
      method: "POST", headers: headers(OWNER), body: JSON.stringify({ bookId: slug }),
    })).status).toBe(403);

    const deconOpen = await app.request("/api/v1/decon-share", {
      method: "POST", headers: headers(OWNER), body: JSON.stringify({ slug }),
    });
    const bookOpen = await app.request("/api/v1/decon-share/book", {
      method: "POST", headers: headers(bookOwner), body: JSON.stringify({ bookId: slug }),
    });
    expect(deconOpen.status).toBe(200);
    expect(bookOpen.status).toBe(200);
    const decon = await deconOpen.json() as { token: string };
    const book = await bookOpen.json() as { token: string };
    expect(decon.token).not.toBe(book.token);
    const deconAgain = await app.request("/api/v1/decon-share", {
      method: "POST", headers: headers(OWNER), body: JSON.stringify({ slug }),
    });
    const bookAgain = await app.request("/api/v1/decon-share/book", {
      method: "POST", headers: headers(bookOwner), body: JSON.stringify({ bookId: slug }),
    });
    expect((await deconAgain.json() as { token: string }).token).toBe(decon.token);
    expect((await bookAgain.json() as { token: string }).token).toBe(book.token);

    const deconView = await app.request(`/api/v1/share/decon/${decon.token}`);
    const bookView = await app.request(`/api/v1/share/book/${book.token}`);
    expect(deconView.status).toBe(200);
    expect((await deconView.json() as { title: string }).title).toBe("同 slug 拆书");
    expect(bookView.status).toBe(200);
    expect((await bookView.json() as { title: string }).title).toBe("同 slug 原创");

    expect((await app.request(`/api/v1/share/decon/${book.token}`)).status).toBe(404);
    expect((await app.request(`/api/v1/share/book/${decon.token}`)).status).toBe(404);
  });
});
