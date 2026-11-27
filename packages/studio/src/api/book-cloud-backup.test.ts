/**
 * 作品上传云端备份：云端收包落库（书、文件、章节、图谱、公开性）。
 * 关系库用隔离 schema，对象存储用本地 S3 兼容服务，图谱用记录语句的替身。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "../../../core/src/__tests__/helpers/pg-catalog-schema.js";
import { __resetS3ForTest, listBookFiles, listChapters, readBook, readBookFile, saveBook, startLocalObjectStore, type LocalObjectStore } from "@skoob/core/db";
import { BackupVisibilityError, importBookBackup, validateWorkspaceGraph, type BackupGraph, type BookBackup } from "./book-cloud-backup.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;
let store: LocalObjectStore;
let dir: string;
let saved: { endpoint?: string; key?: string; secret?: string } | undefined;

/** 图谱替身：只记录语句与参数。 */
function recordingGraph() {
  const writes: Array<{ cypher: string; params?: Record<string, unknown> }> = [];
  const graph: BackupGraph = { executeRead: async () => [], executeWrite: async (cypher, params) => { writes.push({ cypher, ...(params ? { params } : {}) }); } };
  return { graph, writes };
}

const bundle = (id: string, files: Array<[string, string]>, chapters = 1): BookBackup => ({
  schemaVersion: 1,
  book: { id, config: { id, title: "测试作品", genre: "都市", platform: "fanqie", status: "active", targetChapters: 10, chapterWordCount: 2000, tianyanGraphId: id } },
  chapters: Array.from({ length: chapters }, (_, i) => ({ number: i + 1, title: `第${i + 1}章`, status: "approved", wordCount: 10, objectPath: `chapters/000${i + 1}.md`, contentSha256: "", meta: {} })),
  files: files.map(([path, text]) => ({ path, base64: Buffer.from(text).toString("base64") })),
  graph: {
    graphId: id,
    nodes: [{ key: "g", labels: ["Graph"], properties: { graph_id: id, id } }, { key: "e1", labels: ["Entity"], properties: { graph_id: id, name: "主角" } }],
    edges: [{ from: "g", to: "e1", type: "HAS_ENTITY", properties: {} }],
  },
});

it("rejects broken graph references and unsupported properties before durable sync",()=>{
  const graph=bundle("graph-validation",[]).graph!;
  expect(()=>validateWorkspaceGraph(graph)).not.toThrow();
  expect(()=>validateWorkspaceGraph({...graph,nodes:[...graph.nodes,graph.nodes[0]!]})).toThrow("WORKSPACE_GRAPH_REFERENCES_INVALID");
  expect(()=>validateWorkspaceGraph({...graph,edges:[{...graph.edges[0]!,to:"missing"}]})).toThrow("WORKSPACE_GRAPH_REFERENCES_INVALID");
  expect(()=>validateWorkspaceGraph({...graph,nodes:[{...graph.nodes[0]!,properties:{nested:{value:1}}},graph.nodes[1]!]})).toThrow("WORKSPACE_GRAPH_PROPERTIES_INVALID");
});

describeDb("作品上传云端备份（云端收包）", () => {
  beforeAll(async () => {
    pg = await createPgCatalogSchema("cloud_backup");
    dir = await mkdtemp(join(tmpdir(), "skoob-backup-s3-"));
    store = await startLocalObjectStore({ dataDir: dir });
    saved = { endpoint: process.env.SKOOB_S3_ENDPOINT, key: process.env.SKOOB_S3_ACCESS_KEY, secret: process.env.SKOOB_S3_SECRET_KEY };
    process.env.SKOOB_S3_ENDPOINT = store.endpoint;
    process.env.SKOOB_S3_ACCESS_KEY = store.accessKeyId;
    process.env.SKOOB_S3_SECRET_KEY = store.secretAccessKey;
    __resetS3ForTest();
  }, 120_000);
  afterAll(async () => {
    for (const [name, value] of [["SKOOB_S3_ENDPOINT", saved?.endpoint], ["SKOOB_S3_ACCESS_KEY", saved?.key], ["SKOOB_S3_SECRET_KEY", saved?.secret]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    __resetS3ForTest();
    await store?.stop();
    await rm(dir, { recursive: true, force: true });
    await pg?.cleanup();
  });
  beforeEach(async () => { await pg.truncateAll(); });

  it("建书、写回文件与章节、导入图谱、登记为公开", async () => {
    const { graph, writes } = recordingGraph();
    const result = await importBookBackup(bundle("bk-a", [["chapters/0001.md", "第一章正文"], ["outline/story_frame.md", "框架"]]), "u1", true, graph);
    expect(result).toMatchObject({ bookId: "bk-a", graphId: "bk-a", visibility: "public", files: 2, chapters: 1, renamed: false });
    expect((await readBook("bk-a"))?.ownerUserId).toBe("u1");
    expect(await readBookFile("bk-a", "outline/story_frame.md")).toBe("框架");
    expect((await listChapters("bk-a")).map(c => c.number)).toEqual([1]);
    const [asset] = (await pg.pool.query("SELECT visibility, origin FROM asset WHERE type='book' AND slug='bk-a'")).rows;
    expect(asset).toEqual({ visibility: "public", origin: "written" });
    // 图谱：建索引、只按 CloudBackup 标签删旧的，节点按标签组合创建，关系按类型创建
    expect(writes[0]!.cypher).toContain("CREATE INDEX cloud_backup_key");
    expect(writes[1]!.cypher).toBe("MATCH (n:CloudBackup {graph_id:$graphId}) DETACH DELETE n");
    expect(writes.some(w => w.cypher.includes("CREATE (n:`CloudBackup`:`Entity`)"))).toBe(true);
    expect(writes.some(w => w.cypher.includes("[r:`HAS_ENTITY`]"))).toBe(true);
    expect(writes.every(w => !/MATCH \(n \{/u.test(w.cypher))).toBe(true);
  });

  it("再次上传覆盖：云端多出来的旧文件删掉，和本机一致", async () => {
    const { graph } = recordingGraph();
    await importBookBackup(bundle("bk-b", [["a.md", "1"], ["b.md", "2"]]), "u1", false, graph);
    await importBookBackup(bundle("bk-b", [["a.md", "改过"]]), "u1", false, graph);
    expect([...await listBookFiles("bk-b")].sort()).toEqual(["a.md"]);
    expect(await readBookFile("bk-b", "a.md")).toBe("改过");
  });

  it("公开过的作品不能改回私密；私密的可以改成公开", async () => {
    const { graph } = recordingGraph();
    await importBookBackup(bundle("bk-c", []), "u1", false, graph);
    await importBookBackup(bundle("bk-c", []), "u1", true, graph);
    await expect(importBookBackup(bundle("bk-c", []), "u1", false, graph)).rejects.toBeInstanceOf(BackupVisibilityError);
  });

  it("撞上别人的同名书：换带用户后缀的 id，图谱 id 跟着换，不动别人的书", async () => {
    await saveBook({ id: "bk-d", title: "别人的书" }, "someone-else");
    const { graph, writes } = recordingGraph();
    const result = await importBookBackup(bundle("bk-d", [["x.md", "我的"]]), "u1", false, graph);
    expect(result.renamed).toBe(true);
    expect(result.bookId).toMatch(/^bk-d-[0-9a-f]{6}$/u);
    expect(result.graphId).toBe(result.bookId);
    expect((await readBook("bk-d"))?.ownerUserId).toBe("someone-else");
    expect((await readBook(result.bookId))?.config.tianyanGraphId).toBe(result.bookId);
    const nodeWrite = writes.find(w => w.cypher.includes("CREATE (n:`CloudBackup`:`Graph`)"))!;
    const props = (nodeWrite.params!.items as Array<{ properties: Record<string, unknown> }>)[0]!.properties;
    expect(props).toMatchObject({ graph_id: result.bookId, id: result.bookId });
  });
});
