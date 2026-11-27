import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
vi.mock("./runtime-env.js", async importOriginal => ({ ...(await importOriginal<typeof import("./runtime-env.js")>()), isLocalService: () => false }));
import { queryStrict, __setS3ForTest } from "@skoob/core/db";
import { setCredentialResolver } from "@skoob/core";
import { fakeS3 } from "../../../core/src/__tests__/helpers/fake-s3.js";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { bountyState, claimPredefinedBounty, predefinedBountyBooks, registerPredefinedBountyRoutes, seedPredefinedBounties } from "./predefined-book-bounty.js";
import { TIANWANG_CATALOG } from "../data/tianwang-catalog.js";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { once } from "node:events";
import { identityMiddleware, currentIdentity } from "./auth-context.js";
const payment = vi.hoisted(() => ({ quote: vi.fn(), pay: vi.fn() }));
const verification = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("./sub2api-balance.js", () => ({ quotePredefinedReward: payment.quote, payPredefinedReward: payment.pay }));
vi.mock("./predefined-book-verification.js", () => ({ verifyPredefinedBook: verification.run }));
let pg: PgCatalogSchema;
let presetId: string;
beforeAll(async () => { pg = await createPgCatalogSchema("predefined_bounty"); }, 60_000);
beforeEach(async () => {
  await pg.truncateAll();
  payment.quote.mockReset().mockResolvedValue({ amount: 0.7, origin: "https://example.invalid" });
  payment.pay.mockReset().mockResolvedValue(undefined);
  verification.run.mockReset().mockResolvedValue({ chapters: [], checkedAt: new Date().toISOString() });
  __setS3ForTest(fakeS3() as never);
  setCredentialResolver({ hasIdentity: () => Boolean(currentIdentity().userId), userId: () => currentIdentity().userId, apiKey: async () => null });
  const author = TIANWANG_CATALOG.authors[0]!; const book = author.books[0]!;
  [presetId] = (await queryStrict<{ id: string }>("INSERT INTO asset(type,slug,title,author,creator_user_id,visibility) VALUES ('book',$1,$2,$3,'system','public') RETURNING id::text", [book.slug, book.title, author.name])).map(row => row.id);
  await queryStrict("INSERT INTO predefined_book_bounty(asset_id) VALUES ($1)", [presetId]);
  for (const user of ["1", "2"]) {
    const slug = `source-${user}`;
    await queryStrict(`INSERT INTO tianwang_source(source_id,title,author,source_encoding,normalized_encoding,original_sha256,canonical_sha256,original_file_name,chapter_count,owner_user_id)
      VALUES ($1,'book','author','utf-8','utf-8',$2,$2,'book.txt',100,$3)`, [slug, "a".repeat(64), user]);
    const [asset] = await queryStrict<{ id: string }>("INSERT INTO asset(type,slug,title,creator_user_id,visibility,graph_id) VALUES ('book',$1,'book',$2,'public',$1) RETURNING id::text", [slug, user]);
    await queryStrict(`INSERT INTO book_catalog(slug,title,asset_id,graph_id,source_blob_key,agent_count,stage,deconstruction_status,deconstructed_at,deconstructed_by,book_chapters,scope_chapters,audit_report)
      VALUES ($1,'book',$2,$1,'test-source',1,'ready','ready',now(),$3,100,100,'{"passed":true,"completion":{"assetsProcessed":true,"bookChapters":100,"analyzedChapters":100}}')`, [slug, asset!.id, user]);
    await queryStrict("INSERT INTO predefined_book_verification(source_id,asset_id,user_id,source_sha256,chapter_count,evidence,verified_at) VALUES ($1,$2,$3,$4,100,'{}',now())", [slug, presetId, user, "a".repeat(64)]);
  }
}, 60_000);
afterEach(() => { __setS3ForTest(null); setCredentialResolver(null); });
afterAll(async () => { await pg?.cleanup(); });

it("seeds only canonical public platform tasks without catalog placeholders and preserves existing claims", async () => {
  await pg.truncateAll();
  const author = TIANWANG_CATALOG.authors[0]!;
  const books = author.books.slice(0, 6);
  for (const [index, book] of books.entries()) {
    await queryStrict(`INSERT INTO asset(type,slug,title,author,creator_user_id,visibility,blob_key)
      VALUES ('book',$1,$2,$3,$4,$5,$6)`, [book.slug, book.title,
      index === 4 ? "wrong author" : author.name,
      index === 0 ? null : index === 2 ? "1" : "system",
      index === 3 ? "private" : "public", index === 5 ? "uploaded.txt" : null]);
  }
  expect(await seedPredefinedBounties()).toBe(2);
  expect((await predefinedBountyBooks()).map(row => row.slug).sort()).toEqual(books.slice(0, 2).map(book => book.slug).sort());
  await queryStrict("UPDATE predefined_book_bounty SET winner_source_id='claimed-'||asset_id,winner_user_id='1',redeem_code='reward-'||asset_id,paid_at=now()", []);
  expect(await seedPredefinedBounties()).toBe(0);
  const rows = await queryStrict<{ winner_user_id: string; paid: boolean }>("SELECT winner_user_id,paid_at IS NOT NULL AS paid FROM predefined_book_bounty", []);
  expect(rows).toEqual([{ winner_user_id: "1", paid: true }, { winner_user_id: "1", paid: true }]);
  expect(payment.pay).not.toHaveBeenCalled();
});

it("awards exactly one user under a concurrent claim and never credits repeated claims", async () => {
  const result = await Promise.all([claimPredefinedBounty("source-1", "1"), claimPredefinedBounty("source-2", "2")]);
  expect(result.map(row => row?.status).sort()).toEqual(["paid", "taken"]);
  expect(payment.pay).toHaveBeenCalledTimes(1);
  const [winner] = await queryStrict<{ winner_source_id: string; winner_user_id: string }>("SELECT winner_source_id,winner_user_id FROM predefined_book_bounty", []);
  expect(await claimPredefinedBounty(winner!.winner_source_id, winner!.winner_user_id)).toMatchObject({ status: "paid" });
  expect(payment.pay).toHaveBeenCalledTimes(1);
});

it("keeps a failed payment claim, freezes the amount and origin, and retries the same durable credential", async () => {
  payment.pay.mockRejectedValueOnce(new Error("reply lost"));
  expect(await claimPredefinedBounty("source-1", "1")).toMatchObject({ status: "pending" });
  const first = payment.pay.mock.calls[0]![0];
  expect(await claimPredefinedBounty("source-2", "2")).toMatchObject({ status: "taken" });
  expect(await claimPredefinedBounty("source-1", "1")).toMatchObject({ status: "paid" });
  expect(payment.quote).toHaveBeenCalledTimes(1);
  expect(payment.pay.mock.calls[1]![0]).toEqual(first);
  expect(first).toMatchObject({ userId: "1", amount: 0.7 });
});

it("rejects a partial task, private result, changed fingerprint and wrong account", async () => {
  await queryStrict("UPDATE book_catalog SET scope_chapters=2 WHERE slug='source-1'", []);
  await expect(claimPredefinedBounty("source-1", "1")).rejects.toThrow("全书拆完");
  await queryStrict("UPDATE book_catalog SET scope_chapters=100 WHERE slug='source-1'", []);
  // Newly private result fixture: public assets themselves cannot be made private.
  await queryStrict("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES ('book','private-result','book','1','private')", []);
  await queryStrict("UPDATE book_catalog SET asset_id=(SELECT id FROM asset WHERE slug='private-result') WHERE slug='source-1'", []);
  await expect(claimPredefinedBounty("source-1", "1")).rejects.toThrow();
  await queryStrict("UPDATE book_catalog SET asset_id=(SELECT id FROM asset WHERE slug='source-1') WHERE slug='source-1'", []);
  await queryStrict("UPDATE tianwang_source SET canonical_sha256=$1 WHERE source_id='source-1'", ["b".repeat(64)]);
  await expect(claimPredefinedBounty("source-1", "1")).rejects.toThrow();
  expect(await bountyState("source-1", "2")).toBeUndefined();
  expect(await claimPredefinedBounty("source-1", "2")).toBeUndefined();
  expect(payment.pay).not.toHaveBeenCalled();
});

it("cloud verification draw, evidence and reported facts drive the ledger without client-local joins", async () => {
  const app = new Hono(); app.use("*", identityMiddleware); registerPredefinedBountyRoutes(app);
  const headers = { Authorization: "Bearer test", "X-Skoob-User": "1", "Content-Type": "application/json" };
  const chapterIndex = Array.from({ length: 10 }, (_, n) => ({ number: n + 1, fileName: `ch${n + 1}.md`, title: `第${n + 1}章` }));
  const startBody = JSON.stringify({ sourceId: "remote-source", sourceSha256: "c".repeat(64), chapterCount: 10, chapterIndex });
  const start = await app.request(`/api/v1/platform/reward-tasks/${presetId}/verification-start`, { method: "POST", headers, body: startBody });
  expect(start.status).toBe(200);
  const { sampleNumbers } = await start.json() as { sampleNumbers: number[] };
  expect(sampleNumbers).toHaveLength(3);
  const retry = await app.request(`/api/v1/platform/reward-tasks/${presetId}/verification-start`, { method: "POST", headers, body: startBody });
  expect((await retry.json() as { sampleNumbers: number[] }).sampleNumbers).toEqual(sampleNumbers);
  const evidence = await app.request(`/api/v1/platform/reward-tasks/${presetId}/verification-evidence`, { method: "POST", headers,
    body: JSON.stringify({ sourceId: "remote-source", sourceSha256: "c".repeat(64), samples: sampleNumbers.map(number => ({ number, title: `第${number}章`, content: "正文核对一致。".repeat(20) })) }) });
  expect(evidence.status).toBe(200);
  expect(verification.run).toHaveBeenCalledTimes(1);
  const report = await app.request("/api/v1/platform/reward-report", { method: "POST", headers,
    body: JSON.stringify({ sourceId: "remote-source", sourceSha256: "c".repeat(64), chapterCount: 10, completed: true, public: true }) });
  expect(report.status).toBe(200);
  expect(await claimPredefinedBounty("remote-source", "1")).toMatchObject({ status: "paid" });
  const state = await app.request("/api/v1/platform/reward-state?sourceId=remote-source", { headers });
  expect((await state.json() as { bounty: { status: string } }).bounty).toMatchObject({ status: "paid" });
});

it("ordinary uploads cannot enter the activity even if a reward slot is mistakenly added; anonymous users cannot start or claim", async () => {
  const [custom] = await queryStrict<{ id: string }>("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES ('book','custom','custom','1','public') RETURNING id::text", []);
  await queryStrict("INSERT INTO predefined_book_bounty(asset_id) VALUES ($1)", [custom!.id]);
  expect((await predefinedBountyBooks()).map(row => row.id)).toEqual([presetId]);
  const runtime = { startSourceDeconstruction: vi.fn() };
  const app = new Hono(); app.use("*", identityMiddleware); registerPredefinedBountyRoutes(app, runtime as never);
  const url = `/api/v1/tianwang/reward-tasks/${custom!.id}/deconstruction`;
  expect((await app.request(url, { method: "POST" })).status).toBe(401);
  expect((await app.request(url, { method: "POST", headers: { Authorization: "Bearer test", "X-Skoob-User": "local-account" } })).status).toBe(403);
  expect((await app.request(url, { method: "POST", headers: { Authorization: "Bearer test", "X-Skoob-User": "1" } })).status).toBe(409);
  expect((await app.request("/api/v1/deconstructions/source-1/reward", { method: "POST" })).status).toBe(401);
  expect(runtime.startSourceDeconstruction).not.toHaveBeenCalled();
});

it("binds an uploaded full source to a preset task before startup, stops on failed research, and keeps the same random samples on retry", async () => {
  await queryStrict("DELETE FROM predefined_book_verification WHERE source_id='source-1'", []);
  const runtime = { startSourceDeconstruction: vi.fn(async input => ({ slug: input.sourceId, title: "book", chapterCount: 100, stage: "stored" })) };
  const app = new Hono(); app.use("*", identityMiddleware); registerPredefinedBountyRoutes(app, runtime as never);
  const file = new File([Array.from({ length: 100 }, (_, n) => `第${n + 1}章 故事${n}\n${"小火人从城门进入，问候守卫并走向书店。".repeat(80)}\n`).join("")], "book.txt");
  const request = () => { const form = new FormData(); form.append("file", file); return app.request(`/api/v1/tianwang/reward-tasks/${presetId}/deconstruction`, { method: "POST", headers: { Authorization: "Bearer test", "X-Skoob-User": "1" }, body: form }); };
  verification.run.mockRejectedValueOnce(new Error("正文不一致"));
  expect((await request()).status).toBe(422);
  expect(runtime.startSourceDeconstruction).not.toHaveBeenCalled();
  const [pending] = await queryStrict<{ source_id: string; evidence: { sampleNumbers: number[] }; verified_at: Date | null }>("SELECT source_id,evidence,verified_at FROM predefined_book_verification WHERE source_id LIKE 'bounty-%'", []);
  expect(pending!.verified_at).toBeNull(); expect(pending!.evidence.sampleNumbers[0]).toBe(1);
  expect(pending!.evidence.sampleNumbers[1]).toBeGreaterThanOrEqual(35); expect(pending!.evidence.sampleNumbers[2]).toBeGreaterThanOrEqual(75);
  expect((await request()).status).toBe(202);
  expect(verification.run.mock.calls[0]![1].chapters.map((chapter: { number: number }) => chapter.number)).toEqual(verification.run.mock.calls[1]![1].chapters.map((chapter: { number: number }) => chapter.number));
  expect(runtime.startSourceDeconstruction).toHaveBeenCalledTimes(1);
  const [source] = await queryStrict<{ owner_user_id: string }>("SELECT owner_user_id FROM tianwang_source WHERE source_id=$1", [pending!.source_id]);
  expect(source!.owner_user_id).toBe("1");
  expect(await bountyState(pending!.source_id, "1")).toMatchObject({ status: "eligible" });
  expect(payment.pay).not.toHaveBeenCalled();
  runtime.startSourceDeconstruction.mockRejectedValueOnce(new Error("拆书服务启动失败"));
  const failed = await request();
  expect(failed.status).toBe(503);
  expect(await failed.json()).toMatchObject({ error: { code: "DECONSTRUCTION_START_FAILED", message: "拆书服务启动失败" } });
});

it("six concurrent preset uploads with different file bytes verify once and return the same book task without issuing a reward", async () => {
  await queryStrict("DELETE FROM predefined_book_verification WHERE source_id='source-1'", []);
  const start = vi.fn(async (input: { sourceId: string }) => {
    await new Promise(resolve => setTimeout(resolve, 20));
    await queryStrict("INSERT INTO book_catalog(slug,title,stage,deconstruction_status,deconstructed_by) VALUES($1,'book','stored','in_progress','1')", [input.sourceId]);
    return { slug: input.sourceId, title: "book", chapterCount: 100, stage: "stored" };
  });
  const app = new Hono(); app.use("*", identityMiddleware); registerPredefinedBountyRoutes(app, { startSourceDeconstruction: start } as never);
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const file = new File([Array.from({ length: 100 }, (_, n) => `第${n + 1}章 故事\n${"原文正文。".repeat(80)}\n`).join("")], "book.txt");
  try {
    const results = await Promise.all(Array.from({ length: 6 }, async (_, i) => {
      const form = new FormData(); form.append("file", i % 2 ? new File(["\n", file], "renamed.txt") : file);
      const response = await fetch(`${origin}/api/v1/tianwang/reward-tasks/${presetId}/deconstruction`, { method: "POST", headers: { Authorization: "Bearer test", "X-Skoob-User": "1" }, body: form });
      expect(response.status).toBe(202);
      return response.json() as Promise<{ deconstruction: { slug: string } }>;
    }));
    expect(start).toHaveBeenCalledTimes(1); expect(verification.run).toHaveBeenCalledTimes(1);
    expect(new Set(results.map(result => result.deconstruction.slug)).size).toBe(1);
    expect(payment.pay).not.toHaveBeenCalled();
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

it.each(["ready", "in_progress"])("returns the owner's existing %s preset task instead of verifying and starting again", async status => {
  await queryStrict("UPDATE book_catalog SET deconstruction_status=$1,stage=CASE WHEN $1='ready' THEN 'ready' ELSE 'stored' END,deconstructed_at=CASE WHEN $1='ready' THEN deconstructed_at ELSE NULL END WHERE slug='source-1'", [status]);
  const start = vi.fn(); const app = new Hono(); app.use("*", identityMiddleware);
  registerPredefinedBountyRoutes(app, { startSourceDeconstruction: start } as never);
  const form = new FormData(); form.append("file", new File(["不同文件也应复用已有书目任务"], "another.txt"));
  const response = await app.request(`/api/v1/tianwang/reward-tasks/${presetId}/deconstruction`, { method: "POST", headers: { Authorization: "Bearer test", "X-Skoob-User": "1" }, body: form });
  expect(response.status).toBe(202); expect(await response.json()).toMatchObject({ deconstruction: { slug: "source-1", stage: status === "ready" ? "ready" : "stored" } });
  expect(start).not.toHaveBeenCalled(); expect(verification.run).not.toHaveBeenCalled(); expect(payment.pay).not.toHaveBeenCalled();
});

it("does not return a deleted preset task as active or resurrect it on repeat submission", async () => {
  await queryStrict("INSERT INTO deconstruction_record_lifecycle(slug,owner_user_id,deleted_at) VALUES('source-1','1',now())", []);
  const start = vi.fn(); const app = new Hono(); app.use("*", identityMiddleware);
  registerPredefinedBountyRoutes(app, { startSourceDeconstruction: start } as never);
  const form = new FormData(); form.append("file", new File(["原件"], "book.txt"));
  const response = await app.request(`/api/v1/tianwang/reward-tasks/${presetId}/deconstruction`, { method: "POST", headers: { Authorization: "Bearer test", "X-Skoob-User": "1" }, body: form });
  expect(response.status).toBe(503); expect(await response.json()).toMatchObject({ error: { message: expect.stringContaining("恢复") } });
  expect(start).not.toHaveBeenCalled(); expect(verification.run).not.toHaveBeenCalled();
});
