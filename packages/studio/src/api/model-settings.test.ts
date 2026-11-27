import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import { putUserCredential, readUserModelConfig, saveUserModelConfig, syncUserFromSub2api, listUserCredentials, resolveApiKey } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { createStudioServer } from "./server.js";

const gatewayKeys = vi.hoisted(() => vi.fn());
vi.mock("./sub2api-keys.js", async importOriginal => ({ ...await importOriginal<typeof import("./sub2api-keys.js")>(), listGatewayKeys: gatewayKeys }));

describe("用户模型设置的数据库读写闭环", () => {
  let pg: PgCatalogSchema;
  let root: string;
  let app: ReturnType<typeof createStudioServer>;
  let upstream: Server;
  let baseUrl: string;
  const headers = (id: string) => ({ Authorization: "Bearer test", "X-Skoob-User": id, "Content-Type": "application/json" });
  const request = (path: string, id = "alice", body?: unknown) => app.request(`/api/v1${path}`, {
    headers: headers(id), ...(body ? { method: "PUT", body: JSON.stringify(body) } : {}),
  });
  beforeAll(async () => {
    pg = await createPgCatalogSchema("model_settings");
    root = await mkdtemp(join(tmpdir(), "skoob-model-settings-"));
    const config = { version: "0.1.0", name: "models-test", language: "zh", llm: { service: "gaotk", defaultModel: "platform-model", services: [{ service: "gaotk" }] } };
    await writeFile(join(root, "skoob.json"), JSON.stringify(config));
    await syncUserFromSub2api({ id: "alice" });
    await syncUserFromSub2api({ id: "bob" });
    upstream = createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: [{ id: req.headers.authorization?.includes("alice") ? "alice-chat" : "bob-chat" }] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
    app = createStudioServer(config as never, root, { authRequired: true });
  }, 60_000);
  afterAll(async () => { await new Promise<void>((resolve) => upstream.close(() => resolve())); await pg.cleanup(); await rm(root, { recursive: true, force: true }); });

  it("保存自定义 DeepSeek 后只回填当前用户，未配置用户不继承平台文件中的历史默认", async () => {
    const entry = { service: "custom", name: "deepseek", baseUrl: "https://api.deepseek.com", apiFormat: "chat", stream: true, temperature: 0 };
    expect((await request("/services/config", "alice", { service: "custom:deepseek", defaultModel: "deepseek-chat", services: [entry] })).status).toBe(200);
    expect(await (await request("/services/config")).json()).toMatchObject({ service: "custom:deepseek", defaultModel: "deepseek-chat", services: expect.arrayContaining([entry]) });
    expect(await (await request("/services")).json()).toMatchObject({ services: expect.arrayContaining([expect.objectContaining({ service: "custom:deepseek" })]) });
    expect(await (await request("/services/config", "bob")).json()).toMatchObject({ service: null, defaultModel: null, services: [] });
    expect(await readUserModelConfig("bob")).toMatchObject({ serviceKey: null, defaultModel: null, services: [] });
    expect(JSON.stringify(await (await request("/services", "bob")).json())).not.toContain("custom:deepseek");
  });

  it("保存另一家时保留已有自定义服务，内置服务的协议/温度也必须落库", async () => {
    await saveUserModelConfig("alice", { services: [{ service: "custom", name: "existing", baseUrl: "https://existing.invalid/v1" }] });
    const entry = { service: "gaotk", apiFormat: "responses", stream: false, temperature: 0 };
    expect((await request("/services/config", "alice", { services: [entry] })).status).toBe(200);
    expect((await readUserModelConfig("alice")).services).toEqual(expect.arrayContaining([entry, expect.objectContaining({ name: "existing" })]));
    const raw = JSON.parse(await readFile(join(root, "skoob.json"), "utf8"));
    expect(raw.llm.services).toEqual([{ service: "gaotk" }]);
  });

  it("探测使用数据库端点，同名服务和相同密钥尾部也不能串模型缓存或保存校验", async () => {
    for (const id of ["alice", "bob"]) {
      await saveUserModelConfig(id, { serviceKey: "custom:shared", defaultModel: `${id}-chat`, services: [{ service: "custom", name: "shared", baseUrl }] });
      await putUserCredential({ userId: id, serviceKey: "custom:shared", apiKey: `test-${id}-same-tail` });
      const res = await request("/services/custom%3Ashared/models", id);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.models).toContainEqual(expect.objectContaining({ id: `${id}-chat` }));
      expect(body.models).not.toContainEqual(expect.objectContaining({ id: `${id === "alice" ? "bob" : "alice"}-chat` }));
    }
    expect((await request("/services/config", "alice", { service: "custom:shared", defaultModel: "alice-chat" })).status).toBe(200);
  });

  it("工作台加载中转站当前分组模型，新渠道可见且用户目录互不混入", async () => {
    const originalFetch = globalThis.fetch;
    let probes = 0;
    const probe = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "https://lai.gaotk.com/v1/models") {
        probes += 1;
        const auth = new Headers(init?.headers).get("Authorization") ?? "";
        return Response.json({ data: [{ id: auth.includes("alice") ? "openrouter/free" : "bob-private-model" }] });
      }
      if (url === "https://api.kilo.ai/api/openrouter/models") return Response.json({ data: [] });
      if (url === "https://models.dev/api.json") return Response.json({ opencode: { models: {} } });
      return originalFetch(input, init);
    });
    try {
      for (const id of ["alice", "bob"]) {
        await putUserCredential({ userId: id, serviceKey: "gaotk", apiKey: `gateway-${id}` });
        const body = await (await request("/services/models", id)).json();
        expect(body.groups.find((g: { service: string }) => g.service === "gaotk")?.models.map((m: { id: string }) => m.id))
          .toEqual([id === "alice" ? "openrouter/free" : "bob-private-model"]);
        const settings = await (await request("/services/gaotk/models", id)).json();
        expect(settings.models.map((m: { id: string }) => m.id)).toEqual([id === "alice" ? "openrouter/free" : "bob-private-model"]);
        if (id === "alice") expect(settings.models[0].name).toBe("自动选择免费模型 · Free");
      }
      expect(probes).toBe(2);
      await request("/services/gaotk/models?refresh=1", "alice");
      expect(probes).toBe(3);
    } finally { probe.mockRestore(); }
  });

  it("预览与测试使用候选 Key，唯一保存同时更新 Key 和模型；校验或写库失败都保留旧值", async () => {
    process.env.SKOOB_SECRET_KEY = Buffer.alloc(32, 3).toString("base64");
    const oldKey = "gateway-old", newKey = "gateway-new";
    gatewayKeys.mockResolvedValue([{ id: "new", name: "新分组", apiKey: newKey, status: "active", expiresAt: null }]);
    await putUserCredential({ userId: "alice", serviceKey: "gaotk", apiKey: oldKey, upstreamId: "old" });
    await saveUserModelConfig("alice", { serviceKey: "gaotk", defaultModel: "old-model" });
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "https://lai.gaotk.com/v1/models") {
        const auth = new Headers(init?.headers).get("Authorization");
        return Response.json({ data: [{ id: auth === `Bearer ${newKey}` ? "new-model" : "old-model" }] });
      }
      if (url === "https://api.kilo.ai/api/openrouter/models") return Response.json({ data: [] });
      if (url === "https://models.dev/api.json") return Response.json({ opencode: { models: {} } });
      return originalFetch(input, init);
    });
    const assertOld = async () => {
      expect(await resolveApiKey("alice", "gaotk")).toBe(oldKey);
      expect(await readUserModelConfig("alice")).toMatchObject({ defaultModel: "old-model" });
    };
    const patch = { gatewayKeyId: "new", service: "gaotk", defaultModel: "new-model", services: [{ service: "gaotk", apiFormat: "chat", stream: true, temperature: 0.2 }] };
    try {
      const preview = await request("/services/gaotk/models?gatewayKeyId=new");
      expect(preview.status).toBe(200);
      expect((await preview.json()).models.map((model: { id: string }) => model.id)).toEqual(["new-model"]);
      const test = await app.request("/api/v1/services/gaotk/test", { method: "POST", headers: headers("alice"), body: JSON.stringify({ gatewayKeyId: "new", apiKey: "", apiFormat: "chat", stream: true }) });
      expect(test.status).toBe(200);
      expect((await test.json()).models.map((model: { id: string }) => model.id)).toEqual(["new-model"]);
      await assertOld();
      // 预览候选目录不会污染已保存 Key 的模型校验缓存。
      await request("/services/gaotk/models?refresh=1");
      expect((await request("/services/config", "alice", { ...patch, defaultModel: "old-model" })).status).toBe(400);
      await assertOld();
      await pg.pool.query("ALTER TABLE user_model_config ADD CONSTRAINT reject_new_model CHECK (default_model <> 'new-model')");
      const failed = await request("/services/config", "alice", patch);
      expect(failed.status).toBe(500);
      await assertOld();
      await pg.pool.query("ALTER TABLE user_model_config DROP CONSTRAINT reject_new_model");
      const saved = await request("/services/config", "alice", patch);
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ gatewayKeyId: "new", config: { defaultModel: "new-model" } });
      expect(await resolveApiKey("alice", "gaotk")).toBe(newKey);
      expect((await listUserCredentials("alice")).find(key => key.serviceKey === "gaotk")).toMatchObject({ upstreamId: "new", issuedByUs: false });
      expect(await (await request("/services/gaotk/secret")).json()).toMatchObject({ upstreamId: "new" });
      expect(await readUserModelConfig("alice")).toMatchObject({ services: expect.arrayContaining([expect.objectContaining({ temperature: 0.2, stream: true })]) });
      expect((await request("/services/gaotk/models?gatewayKeyId=not-owned")).status).toBe(404);
      gatewayKeys.mockResolvedValue([{ id: "new", apiKey: newKey, status: "active", expiresAt: "2000-01-01T00:00:00Z" }]);
      expect((await request("/services/config", "alice", patch)).status).toBe(400);
      expect((await request("/services/gaotk/models?gatewayKeyId=new", "alice")).status).toBe(400);
    } finally {
      await pg.pool.query("ALTER TABLE user_model_config DROP CONSTRAINT IF EXISTS reject_new_model");
      fetchSpy.mockRestore(); gatewayKeys.mockReset();
    }
  });
});
