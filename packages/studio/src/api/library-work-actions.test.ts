import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterAll, expect, it, vi } from "vitest";
import { closePool, queryStrict } from "@skoob/core/db";
import { libraryWorkTemplateRoutes } from "./library-work-templates.js";
import { createWorkShareRoutes } from "./work-share-routes.js";
import { ApiError } from "./errors.js";

vi.mock("./auth-context.js", async original => ({ ...(await original<object>()),
  identityOf: async (c: { req: { header: (key: string) => string | undefined } }) => ({ userId: c.req.header("X-Test-User") }),
}));

afterAll(closePool);

it("hides only the owner's script from the active library and restores its same share and episode", async () => {
  const author = `library-owner-${randomUUID()}`;
  const id = BigInt(`0x${randomUUID().replaceAll("-", "").slice(0, 15)}`).toString();
  await queryStrict(`INSERT INTO screenplay_project(id,owner_user_id,client_request_id,request_hash,title,mode,form,snapshot_key,snapshot_sha256,source_summary)
    VALUES($1,$2,'request','hash','验收剧本','original','short_drama','fixture','digest','{}')`, [id, author]);
  await queryStrict(`INSERT INTO screenplay_episode(project_id,owner_user_id,ordinal,document_id,draft_revision,title)
    VALUES($1,$2,1,'ep-1',1,'验收第一集')`, [id, author]);
  await queryStrict(`INSERT INTO production_project(id,owner_user_id,client_request_id,request_hash,title,form,source_kind,source_id,
    source_ref,document_revision,document_key,document_sha256) VALUES($1,$2,'request',repeat('a',64),'同编号制作工程','short_drama',
    'book','fixture','{}',1,'fixture',repeat('a',64))`, [id, author]);
  const app = createWorkShareRoutes({});
  const base = `/api/v1/library/works/screenplay/${id}`;
  const authorHeaders = { "X-Test-User": author };
  try {
    expect((await app.request(`${base}/deleted`, { method: "DELETE", headers: { "X-Test-User": "other" } })).status).toBe(404);
    const shared = await (await app.request(`${base}/share`, { method: "POST", headers: authorHeaders })).json();
    expect((await app.request(`/api/v1${shared.path}`)).status).toBe(200);
    expect((await app.request(`${base}/deleted`, { method: "DELETE", headers: authorHeaders })).status).toBe(200);
    expect(await queryStrict("SELECT id FROM screenplay_project WHERE owner_user_id=$1 AND library_deleted_at IS NULL", [author])).toEqual([]);
    expect(await queryStrict("SELECT library_deleted_at FROM production_project WHERE id=$1 AND owner_user_id=$2", [id, author]))
      .toEqual([{ library_deleted_at: null }]);
    expect(await queryStrict("SELECT id::text FROM screenplay_project WHERE owner_user_id=$1 AND library_deleted_at IS NOT NULL", [author])).toEqual([{ id }]);
    expect((await app.request(`/api/v1${shared.path}`)).status).toBe(404);
    expect((await app.request(`${base}/deleted`, { method: "POST", headers: authorHeaders })).status).toBe(200);
    expect(await queryStrict("SELECT id::text FROM screenplay_project WHERE owner_user_id=$1 AND library_deleted_at IS NULL", [author])).toEqual([{ id }]);
    expect((await app.request(`/api/v1${shared.path}`)).status).toBe(200);
  } finally {
    await queryStrict("DELETE FROM decon_share_token WHERE source='screenplay' AND slug=$1 AND created_by=$2", [id, author]);
    await queryStrict("DELETE FROM production_project WHERE id=$1 AND owner_user_id=$2", [id, author]);
    await queryStrict("DELETE FROM screenplay_episode WHERE project_id=$1 AND owner_user_id=$2", [id, author]);
    await queryStrict("DELETE FROM screenplay_project WHERE id=$1 AND owner_user_id=$2", [id, author]);
  }
});

it("publishes saved short-story text to an anonymously readable template without exposing author workspace fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "skoob-library-template-"));
  const author = `library-owner-${randomUUID()}`, story = `story-${randomUUID()}`;
  const [row] = await queryStrict<{ id: string }>(`INSERT INTO short_story(owner_user_id,story_id,title,status,direction,synopsis)
    VALUES($1,$2,'验收短篇','succeeded','不公开的创作说明','真实简介') RETURNING id::text`, [author, story]);
  const id = row!.id;
  try {
    const folder = join(root, "shorts", story, "final");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "short-story.json"), JSON.stringify({ chapters: [{ number: 1, title: "雨夜", content: "第一章正文。" }] }));
    const app = new Hono();
    app.onError((error, context) => {
      if (error instanceof ApiError) return context.json({ error: error.code }, error.status as 401 | 404 | 409);
      throw error;
    });
    app.route("/", libraryWorkTemplateRoutes(root));
    const path = `/api/v1/library/works/short/${id}/template`;
    expect((await app.request(path, { method: "POST" })).status).toBe(401);
    expect((await app.request(path, { method: "POST", headers: { "X-Test-User": "other" } })).status).toBe(404);
    const publish = () => app.request(path, { method: "POST", headers: { "X-Test-User": author } });
    const first = await publish();
    expect(first.status).toBe(200);
    const { templateId } = await first.json();
    expect(await (await publish()).json()).toMatchObject({ templateId });
    const detail = await (await app.request(`/api/v1/library/work-templates/${templateId}`)).json();
    expect(detail).toEqual({ id: templateId, kind: "short", title: "验收短篇", description: "真实简介", sections: [{ title: "第 1 章 雨夜", body: "第一章正文。" }] });
    const listing = await (await app.request("/api/v1/library/work-templates?q=验收短篇")).json();
    expect(listing.templates).toContainEqual({ id: templateId, kind: "short", title: "验收短篇", description: "真实简介" });
  } finally {
    await queryStrict("DELETE FROM library_work_template WHERE work_id=$1 AND owner_user_id=$2", [id, author]);
    await queryStrict("DELETE FROM short_story WHERE id=$1 AND owner_user_id=$2", [id, author]);
    await rm(root, { recursive: true, force: true });
  }
});
