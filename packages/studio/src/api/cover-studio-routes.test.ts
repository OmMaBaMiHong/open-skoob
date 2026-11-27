import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { defaultCoverConfig } from "./cover-strategies.js";
import { registerCoverStudioRoutes } from "./cover-studio-routes.js";
const mock = vi.hoisted(() => ({
  userId: "alice" as string | null, admin: false, readBook: vi.fn(), query: vi.fn(), readObject: vi.fn(), coverUrl: vi.fn(),
  validate: vi.fn(), probe: vi.fn(), load: vi.fn(), save: vi.fn(), models: vi.fn(), compose: vi.fn(), create: vi.fn(), findByKey: vi.fn(), list: vi.fn(), read: vi.fn(), apply: vi.fn(), recompose: vi.fn(),
}));
vi.mock("@skoob/core", () => ({ composeBrainstormPoster: mock.compose, resolveUserModels: mock.models }));
vi.mock("@skoob/core/db", () => ({ canWriteBook: async () => false, readBook: mock.readBook, queryStrict: mock.query, readCoverObject: mock.readObject, coverUrl: mock.coverUrl, getS3: () => ({}), requirePool: vi.fn() }));
vi.mock("./auth-context.js", () => ({ identityOf: async () => ({ userId: mock.userId }), isAdminRequest: async () => mock.admin, runAsUser: (_owner: string, fn: () => unknown) => fn() }));
vi.mock("./cover-strategies.js", async importOriginal => ({ ...await importOriginal<typeof import("./cover-strategies.js")>(), loadCoverConfig: mock.load, saveCoverConfig: mock.save }));
vi.mock("./cover-generation.js", () => ({ validatePlatformCoverConnections: mock.validate, probePlatformCoverConnections: mock.probe }));
vi.mock("./cover-jobs.js", () => ({ createCoverJob: mock.create, findCoverJobByKey: mock.findByKey, listCoverJobs: mock.list, readCoverJob: mock.read, applyBookCover: mock.apply, saveRecomposedJob: mock.recompose, publicCoverJob: async (job: unknown) => job }));
const config = defaultCoverConfig("platform-admin");
const job = { id: "cover-one", status: "completed", imageKey: "revision/poster.png", rawKey: "revision/raw.png", input: { title: "长安旧事", genre: "历史" }, configVersion: 1 };
let app: Hono;
beforeEach(() => {
  vi.clearAllMocks(); mock.userId = "alice"; mock.admin = false;
  mock.validate.mockResolvedValue(undefined); mock.probe.mockResolvedValue({});
  mock.load.mockResolvedValue(structuredClone(config)); mock.save.mockImplementation(async config => ({ ...config, version: 1 }));
  mock.findByKey.mockResolvedValue(null); mock.models.mockResolvedValue(null); mock.create.mockResolvedValue(job); mock.read.mockResolvedValue(job); mock.list.mockResolvedValue([job]); mock.query.mockResolvedValue([]);
  mock.readBook.mockResolvedValue({ title: "真实作品名", ownerUserId: "alice", genre: "历史", coverKey: "old/key", config: { synopsis: "真实简介" } });
  mock.coverUrl.mockImplementation(async key => key ? `https://storage.invalid/${key}` : null);
  mock.readObject.mockResolvedValue({ body: new Uint8Array([1, 2, 3]), contentType: "image/png" }); mock.compose.mockResolvedValue(new Uint8Array([4])); mock.recompose.mockResolvedValue({ ...job, id: "cover-new" });
  app = new Hono(); registerCoverStudioRoutes(app, "/workspace");
});
const request = (path: string, method = "GET", body?: unknown, key?: string) => app.request(`/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
it.each(["/cover-studio/material/book", "/cover-studio/jobs", "/cover-studio/jobs/cover-one", "/admin/covers/config"])("requires login for %s", async path => {
  mock.userId = null; const result = await request(path); expect(result.status).toBe(401); expect(mock.readBook).not.toHaveBeenCalled(); expect(mock.read).not.toHaveBeenCalled();
});
it.each([["GET", "/admin/covers/config"], ["PUT", "/admin/covers/config"], ["POST", "/admin/covers/preview"], ["POST", "/admin/covers/probe"], ["POST", "/admin/covers/jobs"], ["GET", "/admin/covers/jobs"]])("requires platform administration before %s %s reads private data", async (method, path) => {
  const result = await request(path, method, method === "GET" ? undefined : {});
  expect(result.status).toBe(403); expect(mock.load).not.toHaveBeenCalled(); expect(mock.models).not.toHaveBeenCalled(); expect(mock.save).not.toHaveBeenCalled(); expect(mock.create).not.toHaveBeenCalled(); expect(mock.probe).not.toHaveBeenCalled();
});
it("exposes only public style metadata in the anonymous catalog", async () => {
  mock.userId = null; const result = await request("/cover-studio/catalog"); const body = await result.json();
  expect(result.status).toBe(200); expect(body.styles).toHaveLength(6); expect(body.styles[0]).not.toHaveProperty("artStyle"); expect(body.styles[0]).not.toHaveProperty("negativePrompt");
  expect(body).not.toHaveProperty("platformOwnerId"); expect(mock.models).not.toHaveBeenCalled();
});
it("does not seed default styles when the configuration store fails", async () => {
  mock.load.mockRejectedValueOnce(new Error("database unavailable")); const result = await request("/cover-studio/catalog");
  expect(result.status).toBe(503); expect(await result.json()).not.toHaveProperty("styles"); expect(mock.save).not.toHaveBeenCalled();
});
it("loads title, genre and synopsis from the owned book", async () => {
  const result = await request("/cover-studio/jobs", "POST", { bookId: "book-123" }, "create-one");
  expect(result.status).toBe(202);
  expect(mock.create).toHaveBeenCalledWith(expect.objectContaining({ ownerId: "alice", input: { bookId: "book-123", title: "真实作品名", genre: "历史", synopsis: "真实简介" }, key: "create-one", platform: false }));
});
it("blocks another user's book before any generation or image signing", async () => {
  mock.readBook.mockResolvedValueOnce({ ownerUserId: "bob" });
  const result = await request("/cover-studio/jobs", "POST", { bookId: "bobs-book" }, "create-one");
  expect(result.status).toBe(404); expect(mock.create).not.toHaveBeenCalled(); expect(mock.coverUrl).not.toHaveBeenCalled();
});
it("prevents ordinary users from generating public-card candidates", async () => {
  const result = await request("/cover-studio/jobs", "POST", { cardId: "bs-public", title: "长安", genre: "历史" }, "create-one");
  expect(result.status).toBe(403); expect(mock.query).not.toHaveBeenCalled(); expect(mock.create).not.toHaveBeenCalled();
});
it("rejects creation without a request key before invoking generation", async () => {
  const result = await request("/cover-studio/jobs", "POST", { title: "长安", genre: "历史" });
  expect(result.status).toBe(400); expect(mock.create).not.toHaveBeenCalled();
});
it("uses owner and scope when loading private candidates", async () => {
  mock.read.mockResolvedValueOnce(null);
  const result = await request("/cover-studio/jobs/cover-foreign");
  expect(result.status).toBe(404); expect(mock.read).toHaveBeenCalledWith("alice", "cover-foreign", "user");
});
it("does not read image bytes for a candidate outside the user's scope", async () => {
  mock.read.mockResolvedValueOnce(null);
  const result = await request("/cover-studio/jobs/cover-foreign/image?raw=1");
  expect(result.status).toBe(404); expect(mock.readObject).not.toHaveBeenCalled();
});
it("returns only the explicitly requested raw image through an authenticated no-store response", async () => {
  const result = await request("/cover-studio/jobs/cover-one/image?raw=1");
  expect(result.status).toBe(200); expect(mock.readObject).toHaveBeenCalledWith("revision/raw.png");
  expect(result.headers.get("cache-control")).toBe("private, no-store");
});
it("recomposes from the original bytes without creating a paid generation job", async () => {
  const typography = config.styles[0]!.typography;
  const result = await request("/cover-studio/jobs/cover-one/recompose", "POST", { title: "新书名", typography });
  expect(result.status).toBe(200); expect(mock.readObject).toHaveBeenCalledWith("revision/raw.png");
  expect(mock.compose).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]), "新书名", typography);
  expect(mock.recompose).toHaveBeenCalledWith("alice", "user", job, "新书名", typography, new Uint8Array([4])); expect(mock.create).not.toHaveBeenCalled();
});
it("checks target ownership before applying a completed candidate", async () => {
  mock.readBook.mockResolvedValueOnce({ ownerUserId: "bob" });
  const result = await request("/cover-studio/jobs/cover-one/apply", "POST", { bookId: "bobs-book" });
  expect(result.status).toBe(404); expect(mock.apply).not.toHaveBeenCalled();
});
it("publishes with the current admin identity and expected version", async () => {
  mock.admin = true;
  const result = await request("/admin/covers/config", "PUT", { config, expectedVersion: 0 });
  expect(result.status).toBe(200); expect(mock.save).toHaveBeenCalledWith(expect.objectContaining({ platformOwnerId: "alice" }), 0);
});
it("returns an explicit configuration conflict without falsely publishing", async () => {
  mock.admin = true; mock.save.mockRejectedValueOnce(new Error("封面配置版本冲突，请刷新后再保存"));
  const result = await request("/admin/covers/config", "PUT", { config, expectedVersion: 0 });
  expect(result.status).toBe(409); expect(await result.json()).not.toHaveProperty("config");
});
it("previews the chosen media and matching reason without calling models or generation", async () => {
  mock.admin = true;
  const result = await request("/admin/covers/preview", "POST", { title: "长安旧事", genre: "历史" }); const body = await result.json();
  expect(result.status).toBe(200); expect(body.style.id).toBe("history-ark"); expect(body.promptPreview).toContain("古风工笔画"); expect(body.reason).toContain("题材匹配");
  expect(mock.models).not.toHaveBeenCalled(); expect(mock.create).not.toHaveBeenCalled(); expect(mock.compose).not.toHaveBeenCalled();
});
it("returns uninitialized configuration without implicitly enabling defaults", async () => {
  mock.admin = true; mock.load.mockResolvedValueOnce(null);
  const result = await request("/admin/covers/config"); const body = await result.json();
  expect(result.status).toBe(200); expect(body.config).toBeNull(); expect(body.defaults.styles).toHaveLength(6); expect(mock.save).not.toHaveBeenCalled();
});

it("returns the existing receipt before re-reading changed configuration or book material", async () => {
  mock.findByKey.mockResolvedValueOnce(job);
  const result = await request("/cover-studio/jobs", "POST", { bookId: "deleted-book" }, "same-request");
  expect(result.status).toBe(202); expect(mock.findByKey).toHaveBeenCalledWith("alice", "same-request", "user");
  expect(mock.readBook).not.toHaveBeenCalled(); expect(mock.load).not.toHaveBeenCalled(); expect(mock.create).not.toHaveBeenCalled();
});

it.each(["failed", "uncertain"])("recovers a %s job by recomposing its saved raw image without paid generation", async status => {
  mock.read.mockResolvedValueOnce({ ...job, status });
  const result = await request("/cover-studio/jobs/cover-one/recompose", "POST", { title: "重排标题", typography: config.styles[0]!.typography });
  expect(result.status).toBe(200); expect(mock.readObject).toHaveBeenCalledWith("revision/raw.png"); expect(mock.create).not.toHaveBeenCalled();
});

it("checks connections under the current administrator without saving or generating", async () => {
  mock.admin = true;
  const probe = { text: { service: "writer", model: "writer-model", credentialsResolved: true, probeStatus: "connected", message: "模型目录可达" }, image: { service: "image", model: "image-model", credentialsResolved: true, probeStatus: "unsupported", message: "不支持模型目录" }, message: "连接成功不证明实际出图" };
  mock.probe.mockResolvedValueOnce(probe);
  const result = await request("/admin/covers/probe", "POST", { config });
  expect(result.status).toBe(200); expect(await result.json()).toEqual(probe);
  expect(mock.probe).toHaveBeenCalledWith("/workspace", expect.objectContaining({ platformOwnerId: "alice" }));
  expect(mock.save).not.toHaveBeenCalled(); expect(mock.create).not.toHaveBeenCalled(); expect(mock.compose).not.toHaveBeenCalled();
});
it("rejects invalid connection references before publishing a configuration", async () => {
  mock.admin = true; mock.validate.mockRejectedValueOnce(new Error("所选服务未配置凭证"));
  const result = await request("/admin/covers/config", "PUT", { config: { ...config, platformImage: { service: "missing", model: "image-model" } }, expectedVersion: 0 });
  expect(result.status).toBe(503); expect(mock.validate).toHaveBeenCalledWith("/workspace", expect.objectContaining({ platformOwnerId: "alice" }));
  expect(mock.save).not.toHaveBeenCalled(); expect(mock.probe).not.toHaveBeenCalled(); expect(mock.create).not.toHaveBeenCalled();
});
it("allows publishing styles with automatic generation off and no platform model references", async () => {
  mock.admin = true;
  const result = await request("/admin/covers/config", "PUT", { config, expectedVersion: 0 });
  expect(result.status).toBe(200); expect(mock.validate).not.toHaveBeenCalled(); expect(mock.probe).not.toHaveBeenCalled(); expect(mock.save).toHaveBeenCalledOnce();
});

it("uses the persisted card title even when a client submits a different title",async()=>{
  mock.admin=true;mock.query.mockResolvedValue([{title:"诡名：SSS级录名使，开局百万真名",genre:"东方奇幻",synopsis:"已确认简介"}]);
  const result=await request("/admin/covers/jobs","POST",{cardId:"bs-public",title:"错误短标题",genre:"错误题材",synopsis:"错误简介"},"card-cover");
  expect(result.status).toBe(202);
  expect(mock.create.mock.calls[0]![0].input).toMatchObject({title:"诡名：SSS级录名使，开局百万真名",genre:"东方奇幻",synopsis:"已确认简介"});
});
it("rejects a cover belonging to a different public card",async()=>{
  mock.admin=true;mock.read.mockResolvedValue({...job,input:{...job.input,cardId:"bs-other"}});
  const result=await request("/admin/covers/jobs/cover-one/apply","POST",{cardId:"bs-public"});
  expect(result.status).toBe(409);expect(mock.query).not.toHaveBeenCalled();
});
it("does not apply a cover after the card title changed",async()=>{
  mock.admin=true;mock.read.mockResolvedValue({...job,input:{...job.input,cardId:"bs-public"}});
  mock.query.mockResolvedValue([]);
  const result=await request("/admin/covers/jobs/cover-one/apply","POST",{cardId:"bs-public"});
  expect(result.status).toBe(409);expect(mock.query.mock.calls[0]![1]).toEqual(["bs-public",expect.any(String),"长安旧事"]);
});
