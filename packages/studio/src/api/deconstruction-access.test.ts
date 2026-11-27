import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { queryStrict } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { identityMiddleware, runAsUser } from "./auth-context.js";
import { listDeconstructionStates } from "./deconstruction-view.js";
import { createEngineRoutes } from "./engine-routes.js";

describe("private deconstruction task isolation", () => {
  let pg: PgCatalogSchema;
  beforeAll(async () => {
    pg = await createPgCatalogSchema("deconstruction_access");
    await queryStrict(`INSERT INTO book(slug,title,config,owner_user_id) VALUES
      ('alice-book','Alice book','{}','alice'),('bob-book','Bob book','{}','bob')`, []);
    await queryStrict(`INSERT INTO tianwang_source(source_id,title,author,source_encoding,original_sha256,canonical_sha256,original_file_name,owner_user_id)
      VALUES ('alice-source','Alice upload','author','utf-8','raw','canonical','book.txt','alice')`, []);
    await queryStrict(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status) VALUES
      ('book','alice-source','private upload','alice','private','pending'),
      ('book','alice-legacy','private legacy','alice','private','pending'),
      ('book','alice-book','same-name public','bob','public','approved'),
      ('book','public-template','public',NULL,'public','approved')`, []);
    for (const slug of ['alice-book','bob-book','alice-source','alice-legacy','public-template','unknown']) {
      await queryStrict("INSERT INTO book_catalog(slug,title,stage,deconstruction_status) VALUES ($1,$1,'outlining','in_progress')", [slug]);
    }
  }, 60_000);
  afterAll(async () => { await pg.cleanup(); });

  it("lists only the current owner's tasks, including unpublished uploads", async () => {
    const slugs = (id: string) => runAsUser(id, async () => (await listDeconstructionStates()).map(r => r.slug).sort());
    expect(await slugs('alice')).toEqual(['alice-book','alice-legacy','alice-source']);
    expect(await slugs('bob')).toEqual(['bob-book']);
    expect(await listDeconstructionStates()).toEqual([]);
  });

  it("protects stable-ID entity dossiers with the existing private graph gate", async () => {
    const readEntityDossier=vi.fn(async()=>({name:"成员"}));
    const app=new Hono();app.use('*',identityMiddleware);
    app.route('/',createEngineRoutes({projectRoot:'/unused',tianwangRuntime:{readEntityDossier} as never}));
    const url='/api/v1/deconstructions/alice-source/entities/entity-1/dossier';
    expect((await app.request(url)).status).toBe(404);
    expect((await app.request(url,{headers:{Authorization:'Bearer isolation-bob','X-Skoob-User':'bob'}})).status).toBe(404);
    expect(readEntityDossier).not.toHaveBeenCalled();
    expect((await app.request(url,{headers:{Authorization:'Bearer isolation-alice','X-Skoob-User':'alice'}})).status).toBe(200);
    expect(readEntityDossier).toHaveBeenCalledWith('alice-source','entity-1');
  });

  it("rejects non-owner mutation before calling reset, pause or resume", async () => {
    const resetDeconstruction=vi.fn(async () => ({ok:true}));
    const pauseDeconstruction=vi.fn(async () => true);
    const resumeDeconstruction=vi.fn(async () => true);
    const app=new Hono();
    app.use('*', identityMiddleware);
    app.route('/', createEngineRoutes({projectRoot:'/unused',tianwangRuntime:{listDeconstructions:listDeconstructionStates,resetDeconstruction,pauseDeconstruction,resumeDeconstruction} as never}));
    const headers=(id:string)=>({Authorization:`Bearer isolation-${id}`,'X-Skoob-User':id});
    const listed=await (await app.request('/api/v1/deconstructions',{headers:headers('bob')})).json();
    expect(listed.deconstructions.map((r: {slug:string})=>r.slug)).toEqual(['bob-book']);
    // Public graph previews must not expose private chapter source text.
    for (const slug of ['alice-source', 'alice-book', 'alice-legacy', 'public-template', 'unknown']) {
      expect((await app.request(`/api/v1/deconstructions/${slug}/chapters/1/original`, { headers: headers('bob') })).status).toBe(404);
      expect((await app.request(`/api/v1/deconstructions/${slug}/chapters/1/original`)).status).toBe(404);
    }
    for(const action of ['reset','pause','resume']) {
      for(const slug of ['alice-source','alice-book','public-template','unknown']) {
        expect((await app.request(`/api/v1/deconstructions/${slug}/${action}`,{method:'POST',headers:headers('bob')})).status).toBe(404);
      }
      expect((await app.request(`/api/v1/deconstructions/alice-source/${action}`,{method:'POST'})).status).toBe(404);
    }
    expect(resetDeconstruction).not.toHaveBeenCalled();
    expect(pauseDeconstruction).not.toHaveBeenCalled();
    expect(resumeDeconstruction).not.toHaveBeenCalled();
    for(const action of ['reset','pause','resume']) {
      expect((await app.request(`/api/v1/deconstructions/alice-source/${action}`,{method:'POST',headers:headers('alice')})).status).toBe(200);
    }
    expect(resetDeconstruction).toHaveBeenCalledOnce();
    expect(pauseDeconstruction).toHaveBeenCalledOnce();
    expect(resumeDeconstruction).toHaveBeenCalledOnce();
  });
});
