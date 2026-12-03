import { beforeAll, afterAll, expect, it, vi } from "vitest";
import { buildBookLocator, loadProjectConfig } from "@skoob/core";
import { __setS3ForTest, queryStrict, readCapabilityFile, saveNovelLocator, upsertCapability } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { createCloudMotherInstaller,createTemplateContributionRoutes } from "./template-contributions.js";
import { graphAccessGate } from "./resource-access.js";
import { registerDeconstructionPublicationRoutes } from "./deconstruction-publication.js";
import { configureNovelSources, findPublishedNovelSources, novelSkillService, renderSourceReference, resolveNovelSourceSkillId } from "./novel-source-service.js";
import { readContributionLocator } from "./template-contribution-reference.js";
import { Neo4jService } from "../../../engines/tianyan/src/storage/neo4j.js";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
let pg: PgCatalogSchema;
const graph = { executeRead: vi.fn(async () => []), executeWrite: vi.fn(async () => []) };
const app = createTemplateContributionRoutes({ graph: async () => graph, root: "/test" });
registerDeconstructionPublicationRoutes(app);
app.get('/preview/:id', async c => await graphAccessGate(c, c.req.param('id')) ?? c.json({ ok: true }));
const testNeo4jUri = process.env.SKOOB_TEST_NEO4J_URI?.trim();
const testNeo4jUser = process.env.SKOOB_TEST_NEO4J_USER || "neo4j";
const testNeo4jPassword = process.env.SKOOB_TEST_NEO4J_PASSWORD;
const DEFAULT_NEO4J_URI = "bolt://127.0.0.1:7687";
const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const projectConfig = process.env.RUN_NEO4J_TESTS === "1" ? await loadProjectConfig(repoRoot, { consumer: "studio", requireApiKey: false }) : undefined;

type Neo4jEnvironment = {
  SKOOB_NEO4J_URI?: string;
  NEO4J_URI?: string;
};

const resolveAppNeo4jUri = (env: Neo4jEnvironment, projectUri?: string): string =>
  env.SKOOB_NEO4J_URI ?? env.NEO4J_URI ?? projectUri ?? DEFAULT_NEO4J_URI;

const neo4jEndpoint = (uri: string | undefined): string | null => {
  if (!uri) return null;
  try {
    const parsed = new URL(uri);
    if (!["bolt:", "bolt+s:", "bolt+ssc:", "neo4j:", "neo4j+s:", "neo4j+ssc:"].includes(parsed.protocol)) return null;
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
    const host = hostname === "localhost" || hostname === "::1" ? "127.0.0.1" : hostname;
    return `${host}:${parsed.port || "7687"}`;
  } catch {
    return null;
  }
};

const isLoopbackNeo4jUri = (uri: string | undefined): boolean => {
  const endpoint = neo4jEndpoint(uri);
  if (!endpoint) return false;
  const host = endpoint.slice(0, endpoint.lastIndexOf(":"));
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
};

const canUseIsolatedNeo4j = (input: {
  run: string | undefined;
  testUri: string | undefined;
  testPassword: string | undefined;
  appUri: string;
}): boolean => {
  const testEndpoint = neo4jEndpoint(input.testUri);
  const appEndpoint = neo4jEndpoint(input.appUri);
  return input.run === "1"
    && Boolean(input.testPassword)
    && testEndpoint !== null
    && appEndpoint !== null
    && isLoopbackNeo4jUri(input.testUri)
    && testEndpoint !== appEndpoint;
};

const appNeo4jUri = resolveAppNeo4jUri(process.env, projectConfig?.neo4j?.uri);
const useIsolatedNeo4j = canUseIsolatedNeo4j({
  run: process.env.RUN_NEO4J_TESTS,
  testUri: testNeo4jUri,
  testPassword: testNeo4jPassword,
  appUri: appNeo4jUri,
});
const headers = (owner: string) => ({ Authorization: 'Bearer contribution-test', 'X-Skoob-User': owner, 'Content-Type': 'application/json' });
const bundle = () => ({ schemaVersion: 1, sourceId: 'local-book-123', book: { title: '我的拆书成果', author: '原作者', summary: '拆书结构', tags: [] },
  nodes: [ { key: 'root', label: 'Graph', properties: { title: '我的拆书成果', genre: '仙侠' } },
    { key: 'person', label: 'Entity', properties: { name: '主角', type: 'Character', persona: '角色档案' } },
    { key: 'chapter', label: 'Chapter', properties: { number: 1, title: '第一章', summary: '章节提要' } } ],
  edges: [{ from: 'root', to: 'person', type: 'HAS_ENTITY', properties: {} }, { from: 'root', to: 'chapter', type: 'HAS_CHAPTER', properties: {} }] });
const upload = (owner: string, data: unknown, isPublic = false) => app.request('/api/v1/tianwang/contributions', { method: 'POST', headers: headers(owner), body: JSON.stringify({ bundle: data, public: isPublic }) });
beforeAll(async () => { pg = await createPgCatalogSchema('contributions'); }, 60_000);
afterAll(async () => { await pg?.cleanup(); });
it("fails closed for app endpoint collisions and localhost hostname lookalikes", () => {
  const defaultUri = resolveAppNeo4jUri({}, undefined);
  const configuredUri = resolveAppNeo4jUri({}, "bolt://127.0.0.1:54052");
  const gate = (testUri: string | undefined, appUri: string) => canUseIsolatedNeo4j({
    run: "1",
    testUri,
    testPassword: "test-only",
    appUri,
  });

  expect(gate(defaultUri, defaultUri)).toBe(false);
  expect(gate("bolt://localhost:7687", defaultUri)).toBe(false);
  expect(gate("bolt://[::1]:7687", defaultUri)).toBe(false);
  expect(gate(defaultUri, "bolt://[::1]:7687")).toBe(false);
  expect(gate(configuredUri, configuredUri)).toBe(false);
  expect(gate("bolt://localhost.attacker.example:7687", "bolt://127.0.0.1:7687")).toBe(false);
  expect(gate("bolt://127.0.0.1:54052", "bolt://127.0.0.1:7687")).toBe(true);
});
it('allows an account without a subscription, preserves privacy and deduplicates retries', async () => {
  const response = await upload('alice', bundle());
  expect(response.status).toBe(200);
  const first = await response.json();
  expect(first).toMatchObject({ visibility: 'private', title: '我的拆书成果' });
  const second = await (await upload('alice', bundle())).json();
  expect(second.assetId).toBe(first.assetId);
  expect(graph.executeWrite).toHaveBeenCalledTimes(1);
  expect((await app.request(`/preview/${first.slug}`, { headers: headers('bob') })).status).toBe(404);
  const published = await (await upload('alice', bundle(), true)).json();
  expect(published.assetId).toBe(first.assetId);
  expect((await app.request(`/preview/${first.slug}`, { headers: headers('bob') })).status).toBe(200);
  const ownCopy = await (await upload('bob', bundle())).json();
  expect(ownCopy.slug).not.toBe(first.slug);
  expect((await app.request(`/api/v1/deconstructions/${first.slug}/publication`, { method: 'PUT', headers: headers('bob'), body: JSON.stringify({ public: false }) })).status).toBe(404);
  expect((await queryStrict('SELECT source_blob_key,template_only FROM book_catalog WHERE slug=$1', [first.slug]))[0]).toEqual({ source_blob_key: null, template_only: true });
});
it('defaults upload and publication to public, preserves public on reupload and uses the platform price', async () => {
  const data = bundle(); data.sourceId = 'default-public-book';
  const response = await app.request('/api/v1/tianwang/contributions', { method: 'POST', headers: headers('alice'), body: JSON.stringify({ bundle: data }) });
  expect(response.status).toBe(200);
  const asset = await response.json();
  expect(asset.visibility).toBe('public');
  const retried = await upload('alice', data, false);
  expect(retried.status).toBe(200);
  expect(await retried.json()).toMatchObject({ assetId: asset.assetId, visibility: 'public' });
  expect((await app.request(`/api/v1/deconstructions/${asset.slug}/publication`, { method: 'PUT', headers: headers('alice'), body: '{}' })).status).toBe(200);
  expect((await app.request(`/api/v1/deconstructions/${asset.slug}/publication`, { method: 'PUT', headers: headers('alice'), body: JSON.stringify({ public: false }) })).status).toBe(409);
  await queryStrict('UPDATE asset SET unlock_price_yuan=2 WHERE id=$1', [asset.assetId]);
  expect((await app.request(`/preview/${asset.graphId ?? asset.slug}`, { headers: headers('bob') })).status).toBe(403);
});
it('rejects anonymous, private source fields and incomplete/dangling bundles before graph writes', async () => {
  expect((await app.request('/api/v1/tianwang/contributions', { method: 'POST', body: JSON.stringify({ bundle: bundle() }) })).status).toBe(401);
  const privateText = bundle(); Object.assign(privateText.nodes[2]!.properties, { text: '原书全文' });
  expect((await upload('alice', privateText)).status).toBe(400);
  const dangling = bundle(); dangling.edges[0]!.to = 'absent';
  expect((await upload('alice', dangling)).status).toBe(400);
  const empty = bundle(); empty.nodes = [];
  expect((await upload('alice', empty)).status).toBe(400);
});
it('does not register a ready or public asset when graph import fails', async () => {
  graph.executeWrite.mockRejectedValueOnce(new Error('graph offline'));
  const data = bundle(); data.sourceId = 'failed-book';
  expect((await upload('alice', data, true)).status).toBe(503);
  expect(await queryStrict("SELECT id FROM asset WHERE title=$1 AND source='contribution'", [data.book.title])).toHaveLength(3);
});
it("publishes a contribution's existing Skill and index version so the source can be used for remixing", async () => {
  const indexRevision = "a".repeat(64);
  const sourceSkillId = "novel-source-local-book-123-aaaaaaaaaaaa";
  const data = { ...bundle(), schemaVersion: 2, sourceId: "book-with-published-skill",
    reference: { skill: { id: sourceSkillId, kind: "novel-source", version: 3, graphId: "local-book-123",
      sourceBookId: "local-book-123", license: "owned", genre: "仙侠", sourceRevision: indexRevision, indexRevision,
      capabilities: ["query-index", "read-evidence", "fanfic"], queryScope: { maxEvidenceCharactersPerCall: 4000, maxResultsPerCall: 8 } },
    chapters: [1] },
  };
  const firstResponse = await upload("alice", data, true);
  expect(firstResponse.status).toBe(200);
  const first = await firstResponse.json();
  expect(first.skillId).toBe(`novel-source-${first.graphId}-aaaaaaaaaaaa`);
  expect(await resolveNovelSourceSkillId(first.slug, first.graphId)).toBe(first.skillId);
  expect(await findPublishedNovelSources("bob", { bookId: first.slug })).toEqual([
    expect.objectContaining({ skillId: first.skillId, graphId: first.graphId, indexRevision }),
  ]);
  const graphReader = {
    executeRead: async <T,>(cypher:string):Promise<T[]> => (cypher.includes("labels(n)")
      ? data.nodes.map(node=>({...node,labels:[node.label]})) : data.edges) as T[],
    executeWrite:graph.executeWrite,
  };
  const packageAPI=createTemplateContributionRoutes({root:"/test",graph:async()=>graphReader});
  const download=await packageAPI.request(`/api/v1/tianwang/books/${first.slug}/mother-package`,{headers:headers("alice")});
  expect(download.status,await download.clone().text()).toBe(200);
  const downloaded=await download.json();
  expect(downloaded).toMatchObject({sourceId:first.slug,reference:{skill:{indexRevision}}});
  const installer=createCloudMotherInstaller({root:"/test",graph:async()=>graphReader});
  const installed=await installer.install("alice","https://skoob.cc",first.slug,downloaded);
  expect(await installer.install("alice","https://skoob.cc",first.slug,downloaded)).toEqual(installed);
  expect(await installer.lookup("bob","https://skoob.cc",first.slug)).toBeNull();
  expect(await resolveNovelSourceSkillId(installed.slug)).toBe(installed.skillId);
  expect((await app.request(`/preview/${installed.slug}`,{headers:headers("alice")})).status).toBe(200);
  expect((await app.request(`/preview/${installed.slug}`,{headers:headers("bob")})).status).toBe(404);
  expect((await packageAPI.request(`/api/v1/tianwang/books/${installed.slug}/mother-package`,{headers:headers("alice")})).status).toBe(404);
  expect(await readContributionLocator(first.skillId)).toMatchObject({ graphId: first.graphId, indexRevision, referenceOnly: true });
  expect(JSON.parse((await readCapabilityFile(first.skillId, "contribution-reference.json"))!))
    .toMatchObject({ reference: { skill: { id: sourceSkillId }, chapters: [1] } });
  expect(JSON.parse((await readCapabilityFile(first.skillId, "novel-skill.json"))!).capabilities).not.toContain("read-evidence");
  configureNovelSources({ getGraph: async () => ({
    async executeRead<T>(cypher: string, params?: Record<string, unknown>): Promise<T[]> {
      expect(params?.graphId).toBe(first.graphId);
      if (cypher.includes("AS genreLabel")) return [{ genre: "仙侠" }] as T[];
      if (cypher.includes("max(c.number)")) return [{ n: 1 }] as T[];
      if (cypher.includes("AS number")) return [{ number: 1, title: "第一章", summary: "章节提要" }] as T[];
      return [];
    },
  }) });
  try {
    expect(await renderSourceReference({ bookId: "", templateIds: [first.skillId], stage: "volume",
      query: "章节提要", chapterStart: 1, chapterEnd: 1, targetChapters: 1 })).toContain("章节提要");
    expect(await novelSkillService().readEvidence({ skillId: first.skillId, nodeId: "chapter-1" })).toMatchObject({ found: false });
  } finally {
    configureNovelSources({});
  }
  const repeat = await (await upload("alice", data, true)).json();
  expect(repeat).toMatchObject({ assetId: first.assetId, version: first.version, skillId: first.skillId });
  expect((await upload("alice", { ...data, reference: { ...data.reference, chapters: [2] } }, true)).status).toBe(400);
});
it("exports a completed written book's existing manifest and chapter numbers using the contribution endpoint", async () => {
  const slug = "already-written";
  const graphId = "already-written-graph";
  const revision = "b".repeat(64);
  const id = `novel-source-${graphId}-bbbbbbbbbbbb`;
  await queryStrict("INSERT INTO book(slug,title,owner_user_id,status,config) VALUES ($1,'已经写完','alice','completed','{}')", [slug]);
  await saveNovelLocator(buildBookLocator({ bookId: slug, graphId, indexRevision: revision, skill: id }));
  await upsertCapability({ type: "skill", id, title: "已经写完 Skill", creatorUserId: "alice", visibility: "private",
    files: [{ path: "novel-skill.json", content: JSON.stringify({ id, kind: "novel-source", version: 3, graphId, sourceBookId: slug,
      license: "owned", genre: "仙侠", sourceRevision: revision, indexRevision: revision, capabilities: ["fanfic", "query-index"],
      queryScope: { maxEvidenceCharactersPerCall: 4000, maxResultsPerCall: 8 }, body: "本机 Skill 指令" }) }],
  });
  const nativeIndex = { schemaVersion: 2, bookId: slug, title: "已经写完", builtAt: "2026-11-27T00:00:00.000Z",
    sourceRevision: revision, chapters: [{ id: "chapter-1", kind: "chapter", title: "第一章", summary: "",
      chapterNumber: 1, page: 1, sourcePath: "chapters/private-original.md", startOffset: 0, endOffset: 10, contentSha256: revision }],
  };
  __setS3ForTest({ send: async () => ({ Body: { transformToString: async () => JSON.stringify(nativeIndex) } }) } as unknown as Parameters<typeof __setS3ForTest>[0]);
  const data = bundle();
  const sourceGraph = {
    executeRead: async <T,>(cypher: string, params?: Record<string, unknown>): Promise<T[]> => {
      expect(params?.graphId).toBe(graphId);
      return (cypher.includes("labels(n)") ? data.nodes.map(node => ({ ...node, labels: [node.label] })) : data.edges) as T[];
    },
    executeWrite: async () => [],
  };
  const nodeApp = createTemplateContributionRoutes({ graph: async () => sourceGraph, root: "/test" });
  const path = `/api/v1/deconstructions/${slug}/template-bundle`;
  try {
    expect((await nodeApp.request(path, { headers: headers("bob") })).status).toBe(404);
    const response = await nodeApp.request(path, { headers: headers("alice") });
    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(JSON.parse(raw)).toMatchObject({ schemaVersion: 2, reference: { skill: { id, indexRevision: revision }, chapters: [1] } });
    expect(raw).not.toContain("private-original.md");
    expect(raw).not.toContain("本机 Skill 指令");
  } finally {
    __setS3ForTest(null);
  }
});
it.runIf(useIsolatedNeo4j)('round trips real Neo4j assets and strips manuscript fields on export', async () => {
  const real = new Neo4jService({ uri: testNeo4jUri!.replace('localhost','127.0.0.1'), user: testNeo4jUser, password: testNeo4jPassword! });
  const realApp = createTemplateContributionRoutes({ graph: async () => real, root: '/test' });
  const owner = `contribution-test-${randomUUID()}`;
  const graphIds: string[] = [];
  try {
    const response = await realApp.request('/api/v1/tianwang/contributions', { method: 'POST', headers: headers(owner), body: JSON.stringify({ bundle: bundle(), public: false }) });
    expect(response.status).toBe(200);
    const result = await response.json();
    const [row] = await queryStrict<{ graph_id: string }>('SELECT graph_id FROM asset WHERE id=$1', [result.assetId]);
    graphIds.push(row.graph_id);
    const chapters = await real.executeRead<{ title: string }>('MATCH (:Graph {graph_id:$graphId})-[:HAS_CHAPTER]->(c:Chapter) RETURN c.title AS title', { graphId: row.graph_id });
    expect(chapters).toEqual([{ title: '第一章' }]);
    await real.executeWrite("MATCH (n:Chapter {graph_id:$graphId}) SET n.text='绝不导出的原文',n.source_path='/private/source'", { graphId: row.graph_id });
    await real.executeWrite("MATCH (:Graph {graph_id:$graphId})-[r:HAS_CHAPTER]->() SET r.chapters=[1,2],r.weight=3", { graphId: row.graph_id });
    const exported = await realApp.request(`/api/v1/deconstructions/${result.slug}/template-bundle`, { headers: headers(owner) });
    expect(exported.status).toBe(200);
    const text = await exported.text();
    expect(text).not.toContain('绝不导出的原文'); expect(text).not.toContain('/private/source');
    expect(JSON.parse(text).nodes.find((n: { label: string }) => n.label === 'Chapter').properties.number).toBe(1);
    expect(JSON.parse(text).edges.find((e: { type: string }) => e.type === 'HAS_CHAPTER').properties).toEqual({ chapters: [1, 2], weight: 3 });
    expect((await realApp.request(`/api/v1/deconstructions/${result.slug}/template-bundle`, { headers: headers('other') })).status).toBe(404);
    const changed = bundle(); changed.nodes[2]!.properties.summary = '更新后的章节提要';
    const updated = await realApp.request('/api/v1/tianwang/contributions', { method: 'POST', headers: headers(owner), body: JSON.stringify({ bundle: changed, public: true }) });
    expect(updated.status).toBe(200);
    expect((await updated.json()).assetId).toBe(result.assetId);
    const [next] = await queryStrict<{ graph_id: string }>('SELECT graph_id FROM asset WHERE id=$1', [result.assetId]);
    graphIds.push(next.graph_id); expect(next.graph_id).not.toBe(row.graph_id);
  } finally {
    for (const graphId of graphIds) await real.executeWrite('MATCH (n:ContributedTemplate {graph_id:$graphId}) DETACH DELETE n', { graphId });
    await real.close();
  }
}, 30_000);
