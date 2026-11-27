import { expect, it } from "vitest";
import { Hono } from "hono";
import { executionModel, withExecutionModel, executionModelRequest, interruptedExecutionModel } from "./execution-model.js";
import { BackgroundQueue } from "./background-queue.js";

it("recovers the interrupted choice through automatic resume without reusing it for new author actions", () => {
  const choice = { ownerId: "owner", service: "custom:flash", model: "flash" };
  const started = { type: "step.started", data: { stepId: "chapter_write-1", executionModel: choice } } as const;
  const events = [started, { type: "step.failed", data: { stepId: "chapter_write-1" } }] as const;
  expect(interruptedExecutionModel([...events, { type: "workflow.resumed", data: { source: "automatic" } }])).toEqual(choice);
  expect(interruptedExecutionModel([...events, { type: "workflow.resumed", data: { source: "user" } }])).toBeUndefined();
  expect(interruptedExecutionModel([...events, { type: "step.confirmed", data: { stepId: "chapter_write-1" } }])).toBeUndefined();
  expect(interruptedExecutionModel([...events, { type: "step.started", data: { stepId: "chapter_write-2" } }])).toBeUndefined();
});

it("isolates concurrent windows and owners without retaining the previous override", async () => {
  const queue = new BackgroundQueue(1);
  const results = await Promise.all(["deepseek", "other"].map(model => withExecutionModel("owner", { service: "custom", model }, () => queue.run(async () => {
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(executionModel("another-user")).toBeUndefined();
    return executionModel("owner")?.model;
  }))));
  expect(results).toEqual(["deepseek", "other"]);
  expect(executionModel("owner")).toBeUndefined();
});

it.each([{ service: "new" }, { model: "B" }, { service: " ", model: "B" }, { service: "new", model: 1 }])("rejects incomplete request selection before execution (%j)", async body => {
  const app = new Hono(); let executed = false;
  app.use("*", executionModelRequest);
  app.post("/", c => { executed = true; return c.json({}); });
  const response = await app.request("/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  expect(response.status).toBe(400); expect(executed).toBe(false);
});

it("keeps multipart file bodies readable while binding an authenticated model selection", async () => {
  const app = new Hono(); app.use("*", executionModelRequest);
  app.post("/", async c => {
    expect(executionModel("request-owner")).toEqual({ service: "new", model: "B" });
    const form = await c.req.formData();
    return c.json({ file: await (form.get("file") as File).text() });
  });
  const form = new FormData(); form.append("service", "new"); form.append("model", "B"); form.append("file", new File(["完整原件"], "book.txt"));
  const response = await app.request("/", { method: "POST", body: form, headers: { Authorization: "Bearer fixture", "X-Skoob-User": "request-owner" } });
  expect(response.status).toBe(200); expect(await response.json()).toEqual({ file: "完整原件" });
  expect(executionModel("request-owner")).toBeUndefined();
});

it("leaves raw JSON readable by existing engine handlers", async () => {
  const app = new Hono(); app.use("*", executionModelRequest);
  app.post("/", async c => c.json(await c.req.raw.json()));
  const body = { service: "new", model: "B", license: "owned" };
  const response = await app.request("/", { method: "POST", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", Authorization: "Bearer fixture", "X-Skoob-User": "request-owner" } });
  expect(response.status).toBe(200); expect(await response.json()).toEqual(body);
});

it("leaves legacy JSON validation to the handler when the body is null", async () => {
  const app = new Hono(); app.use("*", executionModelRequest);
  app.post("/", async c => c.json(await c.req.raw.json()));
  const response = await app.request("/", { method: "POST", body: "null", headers: { "Content-Type": "application/json" } });
  expect(response.status).toBe(200); expect(await response.json()).toBeNull();
});

it("isolates concurrent HTTP executions and retains their choices in detached background tasks", async () => {
  const queue = new BackgroundQueue(1);
  const pending: Promise<string | undefined>[] = [];
  const app = new Hono(); app.use("*", executionModelRequest);
  app.post("/", c => {
    pending.push(queue.run(async () => { await Promise.resolve(); return executionModel("request-owner")?.model; }));
    return c.json({ accepted: true });
  });
  const responses = await Promise.all(["B", "C"].map(model => app.request("/", { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer fixture", "X-Skoob-User": "request-owner" },
    body: JSON.stringify({ service: "new", model }),
  })));
  expect(responses.map(response => response.status)).toEqual([200, 200]);
  expect(await Promise.all(pending)).toEqual(["B", "C"]);
  expect(executionModel("request-owner")).toBeUndefined();
});
