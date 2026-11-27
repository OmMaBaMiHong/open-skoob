import { createServer, type Server } from "node:http";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LATEST_PROTOCOL_VERSION, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { beforeAll, beforeEach, afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { GeneralAgentStore, queryStrict, registerSource, syncUserFromSub2api } from "@skoob/core/db";
import { setCredentialResolver, type GeneralAttachmentService } from "@skoob/core";
import { randomUUID } from "node:crypto";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { currentIdentity, identityMiddleware, installSub2apiResolver, runAsUser } from "./auth-context.js";
import { createMcpRoutes, MCP_LIMITS } from "./mcp-routes.js";
import { createGeneralAgentRoutes } from "./general-agent/routes.js";
import { GeneralCreationTools } from "./general-agent/creation-tools.js";
import { registerTianwangSourceRoutes } from "./tianwang-source-routes.js";
import { installCredentialResolver } from "./credential-adapter.js";

const subscriptions = vi.hoisted(() => vi.fn());
vi.mock("./sub2api-keys.js", async original => ({ ...await original<typeof import("./sub2api-keys.js")>(), listActiveSubscriptions: subscriptions }));
const MEMBER = "971";
const FREE = "972";
const EXPIRED = "973";
let pg: PgCatalogSchema;
let authServer: Server;
let authOrigin = "";
let memberRevoked = false;
let upstreamUnavailable = false;
const savedVitest = process.env.VITEST;
const servers: Server[] = [];
const token = (id = MEMBER) => `mcp-test-${id}`;
const headers = (id = MEMBER) => ({ Authorization: `Bearer ${token(id)}`, "X-Skoob-User": id, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": LATEST_PROTOCOL_VERSION });
const rpc = (method: string, params: unknown = {}) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
const callBody = (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args });

beforeAll(async () => {
  pg = await createPgCatalogSchema("mcp_access");
  for (const id of [MEMBER, FREE, EXPIRED]) await syncUserFromSub2api({ id: Number(id), email: `mcp-${id}@example.com` });
  await queryStrict("INSERT INTO membership_group(group_id,name,entitlements,is_paid,enabled) VALUES(971,'MCP test',ARRAY['world.simulate']::text[],true,true)", []);
  authServer = createServer((req, res) => {
    const id = [MEMBER, FREE, EXPIRED].find(id => req.headers.authorization === `Bearer ${token(id)}`);
    res.writeHead(id ? 200 : 401, { "Content-Type": "application/json" });
    res.end(JSON.stringify(id ? { data: { id: Number(id) } } : { error: "INVALID_TOKEN" }));
  });
  await new Promise<void>(resolve => authServer.listen(0, "127.0.0.1", resolve));
  const address = authServer.address();
  if (!address || typeof address === "string") throw new Error("test auth server did not start");
  authOrigin = `http://127.0.0.1:${address.port}`;
  delete process.env.VITEST;
  installSub2apiResolver(async () => authOrigin);
  installCredentialResolver();
}, 60_000);

beforeEach(() => {
  memberRevoked = false;
  upstreamUnavailable = false;
  subscriptions.mockReset().mockImplementation(async ({ accessToken }: { accessToken: string }) => {
    if (upstreamUnavailable) throw new Error("upstream unavailable");
    return accessToken === token(FREE) || memberRevoked ? [] : [{ id: 1, groupId: 971, status: "active", expiresAt: new Date(Date.now() + (accessToken === token(EXPIRED) ? -60_000 : 3600_000)).toISOString() }];
  });
});
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()));
});
afterAll(async () => {
  if (savedVitest === undefined) delete process.env.VITEST; else process.env.VITEST = savedVitest;
  installSub2apiResolver(async () => process.env.SKOOB_SUB2API_URL?.trim() || "");
  setCredentialResolver(null);
  if (authServer) await new Promise<void>(resolve => authServer.close(() => resolve()));
  if (pg) await pg.cleanup();
});

function fixture(withTasks = false) {
  const app = new Hono();
  const store = new GeneralAgentStore(pg.pool);
  const reads: Array<{ path: string; userId: string | null }> = [];
  let delay: Promise<void> | undefined;
  let large = false;
  app.route("/", createMcpRoutes({ request: request => app.fetch(request), allowedOrigins: ["http://localhost:9002"] }));
  app.use("/api/v1/*", identityMiddleware);
  if (withTasks) app.route("/", createGeneralAgentRoutes({ store, attachments: { list: async () => [] } as unknown as GeneralAttachmentService, notify: () => undefined }));
  if (withTasks) registerTianwangSourceRoutes(app, { projectRoot: "/tmp/skoob-mcp-fixture", errors: {
    badRequest: message => new HTTPException(400, { message }), notFound: message => new HTTPException(404, { message }),
    forbidden: message => new HTTPException(403, { message }), conflict: message => new HTTPException(409, { message }),
    runtime: error => error instanceof Error ? error : new Error(String(error)),
  } });
  app.get("/api/v1/*", async c => {
    reads.push({ path: new URL(c.req.url).pathname + new URL(c.req.url).search, userId: currentIdentity().userId });
    if (delay) await delay;
    const board = { id: "toutiao", name: "头条", category: "china", domain: "news", status: "success", updatedAt: 1, items: Array.from({ length: 3 }, (_, i) => ({ id: String(i), title: large ? "字".repeat(40_000) : `热点${i}` })), internalPath: "/private/server/path" };
    if (c.req.path.includes("/tianwang-library/kb/")) return c.json({slug:"book",character:{dossier:{name:"改名后",agentUid:"a-stable",media:{media:[{id:2,url:"signed-original",isOriginal:true}]}},timeline:[{chapter:1}],relations:[{description:"图独有事实"}]}});
    if (c.req.path.includes("/tianyan/agents/")) return c.json({agent:{uid:"a-stable",name:"改名后",media:{media:[{id:2,url:"signed-original",isOriginal:true}]}}});
    if (c.req.path.endsWith("/search")) return c.json({ keywords: [c.req.query("keyword")], matches: board.items });
    if (c.req.path.endsWith("/cards")) return c.json({ cards: [{ id: "bs-one", title: "小说", genre: "奇幻", synopsis: "简介", premise: "设定", fullPlan: { internal: true } }], nextCursor: "bs-one" });
    if (c.req.path.endsWith("/boards")) return c.json({ categories: [], boards: [board] });
    return c.json({ board });
  });
  const request = (body = rpc("tools/list"), id = MEMBER, extra: Record<string, string> = {}) => app.request("/mcp", { method: "POST", headers: { ...headers(id), ...extra }, body });
  const call = async (name: string, args: unknown = {}, id = MEMBER) => {
    const response = await request(callBody(name, args), id);
    expect(response.status).toBe(200);
    return (await response.json() as { result: CallToolResult }).result;
  };
  return { app, store, reads, request, call, setDelay: (value: Promise<void>) => { delay = value; }, setLarge: () => { large = true; } };
}

describe("Skoob member MCP", () => {
  it("serves an actual SDK client over HTTP: initialize, list and invoke with authenticated context", async () => {
    const f = fixture();
    const origin = await new Promise<string>(resolve => {
      const server = serve({ fetch: f.app.fetch, hostname: "127.0.0.1", port: 0 }, info => resolve(`http://127.0.0.1:${info.port}`));
      servers.push(server);
    });
    const client = new Client({ name: "mcp-integration-test", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token()}`, "X-Skoob-User": MEMBER } } }));
      expect(client.getServerVersion()?.name).toBe("skoob");
      expect(client.getInstructions()).toContain("复用现有套餐权益，不新增 MCP 总调用次数");
      expect(client.getInstructions()).toContain("换 Key 不会重置同一账号的共享套餐额度");
      expect(client.getInstructions()).toContain("当前尚未签发 MCP 专用 Key");
      const tools = (await client.listTools()).tools;
      expect(tools.map(tool => tool.name)).toEqual(["get_account_access", "list_hotboards", "get_hotboard", "search_hotboards", "list_brainstorm_cards", "get_character_dossier", "get_agent_profile",
        "create_novel", "deconstruct_novel", "simulate_novel", "get_novel_task", "answer_novel_task", "cancel_novel_task", "list_models", "list_novel_sources", "get_creation_workflow", "pause_creation", "resume_creation"]);
      expect(tools.find(tool => tool.name === "create_novel")?.annotations?.readOnlyHint).toBe(false);
      for (const tool of tools.filter(tool => ["list_hotboards", "get_hotboard", "search_hotboards", "list_brainstorm_cards"].includes(tool.name))) {
        expect(tool.description).toContain("需要有效付费会员");
        expect(tool.description).toContain("不新增 MCP 调用次数额度");
        expect(tool.description).toContain("不消耗模型额度");
      }
      const result = await client.callTool({ name: "get_hotboard", arguments: { boardId: "toutiao", limit: 2 } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ board: { id: "toutiao", items: [{ id: "0" }, { id: "1" }] } });
      expect(f.reads).toEqual([{ path: "/api/v1/tianmo/hotboard/boards/toutiao", userId: MEMBER }]);
      expect(JSON.stringify(result)).not.toContain("internalPath");
    } finally { await client.close(); }
  });

  it("rejects absent/invalid credentials, mismatched users and disallowed Origin", async () => {
    const f = fixture();
    expect((await f.app.request("/mcp", { method: "POST", body: rpc("tools/list") })).status).toBe(401);
    expect((await f.request(undefined, MEMBER, { Authorization: "Bearer invalid" })).status).toBe(401);
    expect((await f.request(undefined, MEMBER, { "X-Skoob-User": FREE })).status).toBe(401);
    expect((await f.request(undefined, MEMBER, { Origin: "https://untrusted.example" })).status).toBe(403);
    expect(f.reads).toHaveLength(0);
  });

  it("blocks free, expired, revoked and unverifiable membership while preserving account diagnostics", async () => {
    const f = fixture();
    for (const id of [FREE, EXPIRED]) expect(await f.call("search_hotboards", { keyword: "热点" }, id)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("MEMBERSHIP_REQUIRED") }] });
    expect((await f.call("get_account_access", {}, EXPIRED)).structuredContent).toMatchObject({ membership: { isMember: false } });
    expect((await f.call("search_hotboards", { keyword: "热点" })).isError).not.toBe(true);
    memberRevoked = true;
    expect(await f.call("search_hotboards", { keyword: "热点" })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("MEMBERSHIP_REQUIRED") }] });
    upstreamUnavailable = true;
    expect(await f.call("search_hotboards", { keyword: "热点" })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("MEMBERSHIP_UNAVAILABLE") }] });
    expect(f.reads).toHaveLength(1);
  });

  it("validates paths, limits and keyword length before reading business data; rejects unknown tools", async () => {
    const f = fixture();
    for (const [name, args] of [["get_hotboard", { boardId: "../secret" }], ["search_hotboards", { keyword: "x", limit: 51 }], ["search_hotboards", { keyword: "x".repeat(101) }], ["start_deconstruction", {}]]) {
      expect(await f.call(String(name), args)).toMatchObject({ isError: true });
    }
    expect(f.reads).toHaveLength(0);
  });

  it("returns bounded catalog metadata and card summaries with cursor forwarding", async () => {
    const f = fixture();
    const boards = await f.call("list_hotboards", { category: "china" });
    expect(JSON.stringify(boards)).not.toContain("items");
    const cards = await f.call("list_brainstorm_cards", { limit: 2, after: "bs-previous" });
    expect(cards.structuredContent).toMatchObject({ cards: [{ id: "bs-one", synopsis: "简介" }], nextCursor: "bs-one" });
    expect(JSON.stringify(cards)).not.toContain("fullPlan");
    expect(f.reads[1]?.path).toBe("/api/v1/tianmo/brainstorm/cards?limit=2&summary=1&after=bs-previous");
  });

  it("limits request bytes and batches, refuses standalone streams, and rejects oversized results", async () => {
    const f = fixture();
    expect((await f.request("x".repeat(MCP_LIMITS.requestBytes + 1))).status).toBe(413);
    expect((await f.request(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]))).status).toBe(400);
    expect((await f.app.request("/mcp", { headers: headers() })).status).toBe(405);
    expect((await f.request("{bad-json")).status).toBe(400);
    f.setLarge();
    expect(await f.call("get_hotboard", { boardId: "toutiao" })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("RESULT_TOO_LARGE") }] });
  });

  it("protects total server capacity without imposing a two-call user limit and releases slots", async () => {
    const f = fixture();
    let release!: () => void;
    f.setDelay(new Promise<void>(resolve => { release = resolve; }));
    const pending = Array.from({ length: MCP_LIMITS.concurrentTotal }, (_, i) => f.request(callBody("search_hotboards", { keyword: String(i) })));
    try {
      await vi.waitFor(() => expect(f.reads).toHaveLength(MCP_LIMITS.concurrentTotal), { timeout: 5_000 });
      const blocked = await f.request();
      expect(blocked.status).toBe(503);
      expect(blocked.headers.get("Retry-After")).toBe("1");
      expect(await blocked.json()).toMatchObject({ error: { code: "MCP_SERVER_BUSY", message: expect.stringContaining("不代表套餐额度耗尽") } });
    } finally { release(); for (const response of await Promise.all(pending)) expect(response.status).toBe(200); }
    expect((await f.request()).status).toBe(200);
  });

  it("does not cut off continued calls at 60 requests and reports reuse of existing plan rights without a new quota", async () => {
    const f = fixture();
    for (let i = 0; i < 65; i++) expect((await f.request()).status).toBe(200);
    const diagnostics = await f.call("get_account_access");
    expect(diagnostics.structuredContent).toMatchObject({
      authorization: { credentialType: "account_access_token", dedicatedMcpKeyIssued: false, businessRequiresPaidMember: true },
      usagePolicy: { entitlementSource: "existing_membership_plan", separateMcpCallQuota: false, currentToolsInvokeModels: true, queryToolsInvokeModels: false, modelUsageSource: "existing_user_model_settings_and_service_billing", switchingKeyResetsSharedPlanQuota: false },
      limitsPurpose: "server_capacity_protection_only",
    });
    expect(diagnostics.structuredContent?.limits).not.toHaveProperty("requestsPerMinute");
    expect(diagnostics.structuredContent?.limits).not.toHaveProperty("concurrentPerUser");
    expect(diagnostics.structuredContent).not.toHaveProperty("totalQuota");
  });

  it("queues core jobs in the existing store, preserves selected models/source refs and deduplicates retries", async () => {
    const f = fixture(true);
    const model = { service: "my-saved-provider", model: "my-selected-model" };
    const args = { clientRequestId: randomUUID(), model, kind: "short", instruction: "写一篇雨桥悬疑小说" };
    for (const owner of [FREE, EXPIRED]) expect((await f.call("create_novel", args, owner)).isError).toBe(true);
    expect((await pg.pool.query("SELECT count(*) FROM agent_input WHERE owner_id=$1", [FREE])).rows[0].count).toBe("0");
    const first = (await f.call("create_novel", args)).structuredContent!;
    expect(first).toMatchObject({ status: "queued", statusMeaning: "accepted_not_completed", sessionId: expect.any(String), runId: expect.any(String) });
    const again = (await f.call("create_novel", args)).structuredContent!;
    expect(again.runId).toBe(first.runId); expect(again.sessionId).toBe(first.sessionId);
    expect(await f.call("create_novel", { ...args, model: { ...model, model: "changed-model" } })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("IDEMPOTENCY_CONFLICT") }] });
    const snapshot = await f.store.readSnapshot(MEMBER, String(first.sessionId));
    expect(snapshot.messages).toHaveLength(1);
    expect(snapshot.messages[0]).toMatchObject({ model, creationStrategy: "fast" });
    const decon = (await f.call("deconstruct_novel", { clientRequestId: randomUUID(), model, sourceId: "owned-source" })).structuredContent!;
    expect((await f.store.readSnapshot(MEMBER, String(decon.sessionId))).messages[0]?.capabilityRefs).toEqual([{ kind: "source", id: "owned-source" }]);
    const deconLease = (await f.store.claimRun(String(decon.runId), "mcp-source-fixture", 60_000))!;
    await f.store.consumeInputs(deconLease);
    const sourceQuestion = await f.store.recordQuestion(deconLease, { callId: "scope", question: "确认拆解范围？", options: ["确认"] });
    expect((await f.call("answer_novel_task", { sessionId: decon.sessionId, runId: decon.runId, ...sourceQuestion, messageId: randomUUID(), model, strategy: "fast", answer: "确认", selectedOption: 0 })).isError).not.toBe(true);
    expect((await f.store.readSnapshot(MEMBER, String(decon.sessionId))).messages.at(-1)?.capabilityRefs).toEqual([{ kind: "source", id: "owned-source" }]);
    const resumed = (await f.call("deconstruct_novel", { clientRequestId: randomUUID(), model, sourceId: "owned-source", mode: "resume" })).structuredContent!;
    expect(JSON.stringify((await f.store.readSnapshot(MEMBER, String(resumed.sessionId))).messages[0]?.parts)).toContain("tianwang_resume_deconstruction");
    const sim = (await f.call("simulate_novel", { clientRequestId: randomUUID(), model, bookId: "owned-book", direction: "推演反派下一步", rounds: 2 })).structuredContent!;
    expect(sim.status).toBe("queued");
    expect((await f.store.readSnapshot(MEMBER, String(sim.sessionId))).messages[0]).toMatchObject({ model, creationStrategy: "simulate" });
    expect(await f.call("create_novel", { ...args, apiKey: "must-not-be-forwarded" })).toMatchObject({ isError: true });
  });

  it("returns the native confirmation card, enforces its revision/model and dispatches the confirmed creation port", async () => {
    const f = fixture(true), model = { service: "saved-custom-provider", model: "chosen-model" };
    const receipt = (await f.call("create_novel", { clientRequestId: randomUUID(), model, kind: "long", instruction: "写一部雨桥悬疑小说" })).structuredContent!;
    const sessionId = String(receipt.sessionId), runId = String(receipt.runId);
    const lease = (await f.store.claimRun(runId, "mcp-fixture-worker", 60_000))!;
    const input = (await f.store.consumeInputs(lease))[0]!;
    const start = vi.fn(async () => undefined);
    const native = new GeneralCreationTools(f.store, { authorize: async () => undefined, start, status: async () => null, stop: async () => null });
    await native.capabilities(lease, input)[0]!.tool.execute("proposal", { title: "雨桥", genre: "悬疑", instruction: "雨桥谜案", targetChapters: 10 });
    const task = (await f.call("get_novel_task", { sessionId })).structuredContent!;
    expect(task.question).toMatchObject({ state: "pending", runId, questionId: expect.any(String), revision: 1, action: { intent: { model, strategy: "fast" } } });
    const question = task.question as { questionId: string; revision: number; action: { proposalId: string } };
    const answer = { sessionId, runId, questionId: question.questionId, revision: question.revision, messageId: randomUUID(), model, strategy: "fast", answer: "确认意图并开始创作", selectedOption: 0 };
    expect(await f.call("answer_novel_task", { ...answer, revision: 2 })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("QUESTION_CHANGED") }] });
    expect(await f.call("answer_novel_task", { ...answer, model: { ...model, model: "other" } })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("ACTION_CHANGED") }] });
    expect((await f.call("answer_novel_task", answer)).isError).not.toBe(true);
    expect((await f.call("answer_novel_task", answer)).isError).not.toBe(true);
    expect((await f.call("get_novel_task", { sessionId })).structuredContent?.question).toBeNull();
    const tool = native.capabilities(lease, input)[1]!.tool;
    const call = await f.store.prepareTool(lease, { stepKey: "start", tool: tool.name, input: { proposalId: question.action.proposalId }, sideEffect: true });
    await f.store.startTool(lease, call.id);
    expect((await tool.execute("start", { proposalId: question.action.proposalId })).details).toMatchObject({ status: "waiting_external", bookId: expect.stringContaining("general-novel-") });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ ownerId: MEMBER, intent: expect.objectContaining({ model, strategy: "fast" }) }));
    await f.store.appendEvent(MEMBER, sessionId, runId, { type: "message", payload: { messageId: randomUUID(), role: "assistant", parts: [{ type: "text", text: "六师已开始准备雨桥世界观" }], final: true } });
    expect((await f.call("get_novel_task", { sessionId })).structuredContent?.response).toEqual({ text: "六师已开始准备雨桥世界观", truncated: false });
    expect((await f.call("get_novel_task", { sessionId }, FREE)).isError).toBe(true);
    expect((await f.call("cancel_novel_task", { runId }, FREE)).isError).toBe(true);
    memberRevoked = true;
    expect((await f.call("get_novel_task", { sessionId })).isError).not.toBe(true);
    expect((await f.call("cancel_novel_task", { runId })).isError).not.toBe(true);
    expect((await f.store.readSnapshot(MEMBER, sessionId)).runs[0]?.cancelRequested).toBe(true);
  });

  it("pages only the authenticated owner's sources through the real source route and database", async () => {
    const f = fixture(true);
    const source = { title: "雨桥", author: "作者", sourceEncoding: "utf-8", normalizedEncoding: "utf-8", originalSha256: "a".repeat(64), canonicalSha256: "b".repeat(64), originalFileName: "private.txt", chapterCount: 2 };
    for (const [owner, sourceId] of [[MEMBER, "mcp-source-a"], [MEMBER, "mcp-source-b"], [FREE, "mcp-source-private"]]) await runAsUser(owner!, () => registerSource({ ...source, sourceId: sourceId! }));
    const first = (await f.call("list_novel_sources", { limit: 1 })).structuredContent!;
    expect(first).toMatchObject({ sources: [{ sourceId: "mcp-source-a", chapterCount: 2 }], nextCursor: "mcp-source-a" });
    expect(JSON.stringify(first)).not.toContain("private");
    expect((await f.call("list_novel_sources", { limit: 1, after: first.nextCursor })).structuredContent).toMatchObject({ sources: [{ sourceId: "mcp-source-b" }], nextCursor: null });
    expect((await f.call("list_novel_sources", { limit: 51 })).isError).toBe(true);
    const invalid = await f.app.request("/api/v1/tianwang/sources?owned=1&limit=0", { headers: headers() });
    expect(invalid.status).toBe(400);
    const publicPool = await f.app.request("/api/v1/tianwang/sources", { headers: headers() });
    expect((await publicPool.json() as { sources: unknown[] }).sources).toHaveLength(3);
  });
});

it("delegates character dossier and current Agent reads with the same account and stable UID",async()=>{
 const f=fixture();
 const dossier=await f.call("get_character_dossier",{slug:"book",name:"旧名",agentUid:"a-stable"});
 expect(dossier.structuredContent).toMatchObject({character:{dossier:{agentUid:"a-stable",media:{media:[{id:2,url:"signed-original",isOriginal:true}]}},timeline:[{chapter:1}],relations:[{description:"图独有事实"}]}});
 const agent=await f.call("get_agent_profile",{agentUid:"a-stable"});
 expect(agent.structuredContent).toMatchObject({agent:{uid:"a-stable",name:"改名后",media:{media:[{id:2}]}}});
 expect(f.reads).toEqual([{path:"/api/v1/tianwang-library/kb/book/character/%E6%97%A7%E5%90%8D?agentUid=a-stable",userId:MEMBER},{path:"/api/v1/tianyan/agents/a-stable",userId:MEMBER}]);
});
