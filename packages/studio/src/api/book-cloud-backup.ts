/**
 * 作品上传云端备份（客户端本地跑完 → 用户自己选择上传）。
 *
 *   本地  POST /api/v1/books/:id/cloud-backup     打包书稿 + 章节索引 + 图谱，带用户令牌发到云端
 *   云端  POST /api/v1/cloud-backup/books         收包：建/覆盖这本书、写回文件与章节、替换图谱、登记公开性
 *
 * 公开性：默认公开（上传前前端必须提示）。公开的作品资产**不能改回私密**（迁移 124 的触发器：
 * 别人可能已经解锁、二创），只想备份的选私密，之后随时可再公开。
 * 云端书 id 全局唯一：撞上别人的同名书时换一个带用户后缀的 id，图谱 id 跟着换。
 * 图谱导入走 CloudBackup 标签 + 索引，删除与匹配都不做无标签扫描（线上图库禁止全表扫描），也不依赖 apoc。
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Session } from "neo4j-driver";
import {
  deleteBookFile, invalidateAssetCache, listBookFiles, listChapters, putBookFileBytes, queryStrict,
  readBook, readBookFileBytes, replaceChapters, saveBook,
} from "@skoob/core/db";
import { identityOf } from "./auth-context.js";

export interface BackupGraph {
  executeRead<T>(cypher: string, params?: Record<string, unknown>): Promise<T[]>;
  executeWrite(cypher: string, params?: Record<string, unknown>): Promise<unknown>;
  getSession?(): Session;
}

const LABEL = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;
const MAX_FILES = 10_000;
/** 原始文件合计上限：base64 后约 95MB，压在线上 nginx 的 100MB 请求体上限之内。 */
const MAX_BYTES = 70 * 1024 * 1024;

const PropertiesSchema = z.record(z.string(), z.unknown());
export const BookBackupSchema = z.object({
  schemaVersion: z.literal(1),
  book: z.object({ id: z.string().min(1).max(200), config: PropertiesSchema }),
  chapters: z.array(z.object({
    number: z.number().int().positive(), title: z.string(), status: z.string(), wordCount: z.number().int().nonnegative(),
    objectPath: z.string(), contentSha256: z.string(), meta: PropertiesSchema,
  })).max(20_000),
  files: z.array(z.object({ path: z.string().min(1).max(500), base64: z.string() })).max(MAX_FILES),
  graph: z.object({
    graphId: z.string().min(1).max(300),
    nodes: z.array(z.object({ key: z.string(), labels: z.array(z.string().regex(LABEL)).min(1).max(8), properties: PropertiesSchema })).max(200_000),
    edges: z.array(z.object({ from: z.string(), to: z.string(), type: z.string().regex(LABEL), properties: PropertiesSchema })).max(500_000),
  }).nullable(),
}).strict();
export type BookBackup = z.infer<typeof BookBackupSchema>;

/** 图谱属性转成可 JSON 往返的值：大整数转数字，时间类型转 ISO 字符串。 */
function plain(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(plain);
  const v = value as { toNumber?: () => number; low?: number; high?: number; year?: unknown; toString(): string };
  if (typeof v.toNumber === "function") return v.toNumber();
  if (v.year !== undefined && typeof v.toString === "function") return v.toString();
  return Object.fromEntries(Object.entries(value).map(([k, x]) => [k, plain(x)]));
}
const plainProps = (props: Record<string, unknown>) => plain(props) as Record<string, unknown>;

/** 本地：把一本书打包。只给书主用（调用方校验）。 */
export async function exportBookBackup(bookId: string, graph: BackupGraph | null, includeFiles = true): Promise<BookBackup> {
  const book = await readBook(bookId);
  if (!book) throw new Error("BOOK_NOT_FOUND");
  const chapters = (await listChapters(bookId)).map(c => ({ ...c, meta: c.meta ?? {} }));
  const files: BookBackup["files"] = [];
  let total = 0;
  for (const path of includeFiles ? await listBookFiles(bookId) : []) {
    const bytes = await readBookFileBytes(bookId, path);
    if (!bytes) continue;
    total += bytes.byteLength;
    if (total > MAX_BYTES) throw new Error("BACKUP_TOO_LARGE");
    files.push({ path, base64: Buffer.from(bytes).toString("base64") });
  }
  const graphId = typeof book.config.tianyanGraphId === "string" ? book.config.tianyanGraphId : "";
  let graphPart: BookBackup["graph"] = null;
  if (graph && graphId) {
    // 本机图库，按属性扫描没有问题；云端导入另走标签
    const nodes = await graph.executeRead<{ key: string; labels: string[]; properties: Record<string, unknown> }>(
      "MATCH (n {graph_id:$graphId}) RETURN coalesce(n.backup_key,elementId(n)) AS key, labels(n) AS labels, properties(n) AS properties", { graphId });
    const edges = await graph.executeRead<{ from: string; to: string; type: string; properties: Record<string, unknown> }>(
      "MATCH (a {graph_id:$graphId})-[r]->(b {graph_id:$graphId}) RETURN coalesce(a.backup_key,elementId(a)) AS from, coalesce(b.backup_key,elementId(b)) AS to, type(r) AS type, properties(r) AS properties", { graphId });
    graphPart = {
      graphId,
      nodes: nodes.map(n => ({ key: n.key, labels: n.labels.filter(l => LABEL.test(l) && l !== "CloudBackup"), properties: plainProps(Object.fromEntries(Object.entries(n.properties).filter(([key])=>key!=="backup_key"))) })).filter(n => n.labels.length),
      edges: edges.filter(e => LABEL.test(e.type)).map(e => ({ ...e, properties: plainProps(e.properties) })),
    };
  }
  return BookBackupSchema.parse({ schemaVersion: 1, book: { id: book.id, config: book.config }, chapters, files, graph: graphPart });
}

const shortHash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 6);

/**
 * 云端：这本书在云端用哪个 id。自己的同名书就覆盖；别人的、或已删除留了标记的（删除后同 id 不能再建），
 * 换带用户后缀的 id。
 */
async function targetBookId(id: string, userId: string): Promise<string> {
  const usable = async (candidate: string): Promise<boolean> => {
    const [deleted] = await queryStrict<{ slug: string }>("SELECT slug FROM book_deletion WHERE slug=$1", [candidate]);
    if (deleted) return false;
    const existing = await readBook(candidate);
    return !existing || existing.ownerUserId === userId;
  };
  if (await usable(id)) return id;
  const base = `${id}-${shortHash(userId)}`;
  for (let n = 0; n < 20; n += 1) {
    const candidate = n === 0 ? base : `${base}-${n + 1}`;
    if (await usable(candidate)) return candidate;
  }
  throw new Error("BOOK_ID_TAKEN");
}

/** 图谱属性里等于旧图谱 id 的字符串都换成新 id（graph_id、Graph 节点的 id 等）。 */
function rewriteGraphId(props: Record<string, unknown>, from: string, to: string): Record<string, unknown> {
  if (from === to) return props;
  return Object.fromEntries(Object.entries(props).map(([k, v]) => [k, ["graph_id", "graphId", "id"].includes(k) && v === from ? to : v]));
}

/**
 * 替换云端这本书的图谱。不依赖 apoc（云端图库未必装了）：按标签组合、关系类型分组，
 * 标签/类型名已按 LABEL 正则校验过，才拼进语句。
 */
export async function replaceGraph(graph: BackupGraph, part: NonNullable<BookBackup["graph"]>, graphId: string): Promise<void> {
  await graph.executeWrite("CREATE INDEX cloud_backup_key IF NOT EXISTS FOR (n:CloudBackup) ON (n.graph_id, n.backup_key)");
  await graph.executeWrite("MATCH (n:CloudBackup {graph_id:$graphId}) DETACH DELETE n", { graphId });
  await writeGraph(graph,part,graphId);
}

/** The execution lease belongs to this book; replacing its complete graph is one transaction. */
export async function replaceWorkspaceGraph(graph:BackupGraph,part:NonNullable<BookBackup["graph"]>):Promise<void> {
  validateWorkspaceGraph(part);
  if(!graph.getSession)throw new Error("WORKSPACE_GRAPH_TRANSACTION_UNAVAILABLE");
  await graph.executeWrite("CREATE INDEX cloud_backup_key IF NOT EXISTS FOR (n:CloudBackup) ON (n.graph_id, n.backup_key)");
  const session=graph.getSession();
  try {await session.executeWrite(async tx=>{
    await tx.run("MATCH (n {graph_id:$graphId}) DETACH DELETE n",{graphId:part.graphId});
    await writeGraph({executeRead:graph.executeRead.bind(graph),executeWrite:(cypher,params)=>tx.run(cypher,params)},part,part.graphId);
  });} finally {await session.close();}
}

/** Reject unsupported Neo4j properties before accepting a durable sync batch. */
export function validateWorkspaceGraph(part:NonNullable<BookBackup["graph"]>):void {
  const keys=new Set(part.nodes.map(node=>node.key));
  if(keys.size!==part.nodes.length || part.edges.some(edge=>!keys.has(edge.from)||!keys.has(edge.to)))throw new Error("WORKSPACE_GRAPH_REFERENCES_INVALID");
  const scalar=(value:unknown)=>typeof value==="string" || typeof value==="boolean" || typeof value==="number" && Number.isFinite(value);
  for(const item of [...part.nodes,...part.edges])for(const value of Object.values(item.properties)) {
    if(value===null || scalar(value))continue;
    if(Array.isArray(value) && value.every(scalar) && new Set(value.map(v=>typeof v)).size<=1)continue;
    throw new Error("WORKSPACE_GRAPH_PROPERTIES_INVALID");
  }
}

async function writeGraph(graph:BackupGraph,part:NonNullable<BookBackup["graph"]>,graphId:string):Promise<void> {
  const byLabels = new Map<string, Array<{ properties: Record<string, unknown> }>>();
  for (const n of part.nodes) {
    const labels = [...new Set([...n.labels, "CloudBackup"])].filter(l => LABEL.test(l)).sort();
    const key = labels.map(l => `\`${l}\``).join(":");
    const list = byLabels.get(key) ?? [];
    list.push({ properties: { ...rewriteGraphId(n.properties, part.graphId, graphId), graph_id: graphId, backup_key: n.key } });
    byLabels.set(key, list);
  }
  for (const [labels, items] of byLabels) {
    for (let i = 0; i < items.length; i += 500) {
      await graph.executeWrite(`UNWIND $items AS item CREATE (n:${labels}) SET n = item.properties`, { items: items.slice(i, i + 500) });
    }
  }
  const byType = new Map<string, Array<NonNullable<BookBackup["graph"]>["edges"][number]>>();
  for (const e of part.edges) {
    if (!LABEL.test(e.type)) continue;
    const list = byType.get(e.type) ?? [];
    list.push(e);
    byType.set(e.type, list);
  }
  for (const [type, edges] of byType) {
    for (let i = 0; i < edges.length; i += 500) {
      await graph.executeWrite(
        `UNWIND $edges AS e
         MATCH (a:CloudBackup {graph_id:$graphId, backup_key:e.from}), (b:CloudBackup {graph_id:$graphId, backup_key:e.to})
         CREATE (a)-[r:\`${type}\`]->(b) SET r = e.properties`,
        { graphId, edges: edges.slice(i, i + 500) });
    }
  }
}

export interface ImportResult { readonly bookId: string; readonly graphId: string | null; readonly visibility: "public" | "private"; readonly files: number; readonly chapters: number; readonly renamed: boolean }

export class BackupVisibilityError extends Error {}

/** 云端：收包落库。 */
export async function importBookBackup(bundle: BookBackup, userId: string, publish: boolean, graph: BackupGraph | null): Promise<ImportResult> {
  const bookId = await targetBookId(bundle.book.id, userId);
  const renamed = bookId !== bundle.book.id;
  // 图谱 id 跟书 id 用同一个后缀
  const graphId = bundle.graph ? `${bundle.graph.graphId}${renamed ? bookId.slice(bundle.book.id.length) : ""}` : null;
  // 公开过的作品不能改回私密（与迁移 124 一致）——先查清楚再动数据
  const [asset] = await queryStrict<{ visibility: string }>("SELECT visibility FROM asset WHERE type='book' AND slug=$1", [bookId]);
  if (asset?.visibility === "public" && !publish) throw new BackupVisibilityError("这部作品已经公开，不能改回私密。");
  const config: Record<string, unknown> = { ...bundle.book.config, id: bookId, ...(graphId ? { tianyanGraphId: graphId } : {}) };
  await saveBook(config, userId);
  const incoming = new Set(bundle.files.map(f => f.path));
  for (const file of bundle.files) await putBookFileBytes(bookId, file.path, Buffer.from(file.base64, "base64"));
  // 备份是镜像：云端多出来的旧文件删掉，和本机保持一致
  for (const path of await listBookFiles(bookId)) if (!incoming.has(path)) await deleteBookFile(bookId, path);
  await replaceChapters(bookId, bundle.chapters);
  if (graph && bundle.graph && graphId) await replaceGraph(graph, bundle.graph, graphId);
  const title = String(config.title ?? bookId);
  await queryStrict(
    `INSERT INTO asset(type, slug, title, creator_user_id, visibility, review_status, graph_id, source, origin)
     VALUES('book', $1, $2, $3, $4, 'approved', $5, 'backup', 'written')
     ON CONFLICT(slug) WHERE type='book' DO UPDATE SET title=EXCLUDED.title, graph_id=EXCLUDED.graph_id,
       visibility=CASE WHEN asset.visibility='public' THEN 'public' ELSE EXCLUDED.visibility END, updated_at=now()`,
    [bookId, title, userId, publish ? "public" : "private", graphId]);
  invalidateAssetCache();
  return { bookId, graphId, visibility: publish ? "public" : "private", files: bundle.files.length, chapters: bundle.chapters.length, renamed };
}

const UploadSchema = z.object({ bundle: BookBackupSchema, public: z.boolean().default(true) }).strict();

export function createBookCloudBackupRoutes(options: {
  graph: () => Promise<BackupGraph>;
  /** 本地模式下的云端地址；云端自身返回 null（不再往上转）。 */
  cloudOrigin: () => string | null;
  isOwner: (bookId: string, userId: string) => Promise<boolean>;
}) {
  const app = new Hono();
  app.use("/api/v1/cloud-backup/books", bodyLimit({ maxSize: 100 * 1024 * 1024 }));

  // 云端收包
  app.post("/api/v1/cloud-backup/books", async c => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录官方账号再上传。" } }, 401);
    const input = UploadSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: { code: "INVALID_BACKUP", message: input.error.issues[0]?.message ?? "备份包格式不正确" } }, 400);
    try {
      const result = await importBookBackup(input.data.bundle, userId, input.data.public, input.data.bundle.graph ? await options.graph() : null);
      return c.json({ ok: true, ...result });
    } catch (error) {
      if (error instanceof BackupVisibilityError) return c.json({ error: { code: "ALREADY_PUBLIC", message: error.message } }, 409);
      if (error instanceof Error && error.message === "BOOK_ID_TAKEN") return c.json({ error: { code: "BOOK_ID_TAKEN", message: "云端已有同名作品，请先在本机改个书名再上传。" } }, 409);
      console.error("[cloud-backup] import failed", error instanceof Error ? error.message : error);
      return c.json({ error: { code: "BACKUP_FAILED", message: "云端没能完整收下这次备份，请稍后重试；本机内容不受影响。" } }, 503);
    }
  });

  // 本机发起上传
  app.post("/api/v1/books/:id/cloud-backup", async c => {
    const identity = await identityOf(c);
    if (!identity.userId || !identity.accessToken) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录官方账号再上传。" } }, 401);
    const origin = options.cloudOrigin();
    if (!origin) return c.json({ error: { code: "ALREADY_ON_PLATFORM", message: "这部作品已经在云端。" } }, 409);
    const bookId = c.req.param("id");
    if (!await options.isOwner(bookId, identity.userId)) return c.json({ error: { code: "NOT_OWNER", message: "只能上传自己的作品。" } }, 403);
    const body = await c.req.json().catch(() => ({})) as { public?: unknown };
    if (body.public !== undefined && typeof body.public !== "boolean") return c.json({ error: { code: "INVALID_INPUT", message: "请选择公开或私密。" } }, 400);
    let bundle: BookBackup;
    try { bundle = await exportBookBackup(bookId, await options.graph().catch(() => null)); }
    catch (error) {
      const code = error instanceof Error ? error.message : "EXPORT_FAILED";
      return c.json({ error: { code, message: code === "BACKUP_TOO_LARGE" ? "作品文件超过 70MB，暂不支持一次上传。" : "没能读取这部作品，请稍后重试。" } }, code === "BOOK_NOT_FOUND" ? 404 : 500);
    }
    try {
      const response = await fetch(`${origin}/api/v1/cloud-backup/books`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(600_000),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${identity.accessToken}`, "X-Skoob-User": identity.userId },
        body: JSON.stringify({ bundle, public: body.public ?? true }),
      });
      return new Response(response.body, { status: response.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    } catch {
      return c.json({ error: { code: "CLOUD_UNAVAILABLE", message: "暂时连不上云端，备份没有完成；本机内容不受影响，稍后再试。" } }, 502);
    }
  });
  return app;
}
