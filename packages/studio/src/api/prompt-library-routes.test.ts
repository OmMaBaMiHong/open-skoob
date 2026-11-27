import { createEngineRoutes } from "./engine-routes.js";
import { pickSharedSynopsisTemplate } from "@skoob/core";
import { beforeAll, beforeEach, afterAll, it, expect } from "vitest";
import { Hono } from "hono";
import { ensurePromptLibrary, resolveStepPrompt, saveBookPromptReferences, saveTaskPromptReferences, readTaskPromptReferences, resolvePromptReferences, withPromptContext, updatePromptLibrary, choosePromptRoute, type PromptTemplate } from "@skoob/core";
import { syncUserFromSub2api, invalidateAssetCache } from "@skoob/core/db";
import { createPromptLibraryRoutes } from "./prompt-library-routes.js";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";

let pg: PgCatalogSchema;
const headers = (user = "811") => ({ Authorization: "Bearer isolated-test-token", "X-Skoob-User": user, "Content-Type": "application/json" });
const app = () => new Hono().route("/", createPromptLibraryRoutes());
const put = (kind: string, record: { id: string }) => app().request(`/api/v1/admin/prompt-library/${kind}/${record.id}`, { method: "PUT", headers: headers(), body: JSON.stringify(record) });
beforeAll(async () => { pg = await createPgCatalogSchema("prompt_library"); }, 60000);
beforeEach(async () => {
  await pg.truncateAll(); invalidateAssetCache();
  for (const [id, email] of [[811, "admin@example.com"], [812, "reader@example.com"]] as const) await syncUserFromSub2api({ id, email, username: `test-${id}`, role: "user" }, { isMember: false, plan: null, expiresAt: null });
});
afterAll(async () => { if (pg) await pg.cleanup(); });

it("protects admin records and exposes enabled metadata without prompt content", async () => {
  expect((await app().request("/api/v1/admin/prompt-library", { headers: headers("812") })).status).toBe(403);
  expect((await app().request("/api/v1/admin/prompt-library/templates/a", { method: "PUT", headers: headers("812"), body: "{}" })).status).toBe(403);
  expect((await app().request("/api/v1/prompt-library")).status).toBe(401);
  const publicList = await app().request("/api/v1/prompt-library", { headers: headers("812") });
  expect(publicList.status).toBe(200);
  const body = await publicList.json();
  expect(body.templates.length).toBeGreaterThan(20);
  expect(body.templates.every((t: Record<string, unknown>) => !('content' in t) && t.enabled)).toBe(true);
  expect(body).not.toHaveProperty("agents");
});

it("stores several templates per step and atomically changes the default", async () => {
  const library = await ensurePromptLibrary();
  const base = library.templates.find(t => t.id === "writing-outline")!;
  const alternate = { ...base, id: "outline-custom", name: "我的大纲", isDefault: true };
  expect((await put("templates", alternate)).status).toBe(200);
  const updated = await ensurePromptLibrary();
  expect(updated.templates.filter(t => t.business === "writing" && t.step === "outline")).toHaveLength(4);
  expect(updated.templates.filter(t => t.business === "writing" && t.step === "outline" && t.isDefault).map(t => t.id)).toEqual([alternate.id]);
  expect((await put("templates", { ...alternate, content: "missing skill contract" })).status).toBe(400);
  expect((await ensurePromptLibrary()).templates.find(t => t.id === alternate.id)?.content).toBe(base.content);
});

it("validates step/agent/style links and retains deconstruction output placeholders", async () => {
  const library = await ensurePromptLibrary();
  const route = { id: "urban-outline", name: "都市大纲", business: "writing", step: "outline", genres: ["都市"], priority: 10, templateId: "writing-title_synopsis", enabled: true };
  expect((await put("routes", route)).status).toBe(400);
  expect((await put("routes", { ...route, templateId: "writing-outline", styleId: "writing-worldview" })).status).toBe(400);
  expect((await put("routes", { ...route, templateId: "writing-outline", styleId: "style-humorous", agentId: "agent-writing-outline" })).status).toBe(200);
  const style = library.templates.find(t => t.id === "style-humorous")!;
  expect((await put("templates", { ...style, enabled: false })).status).toBe(400);
  const chapter = library.templates.find(t => t.id === "deconstruction-chapter-card")!;
  expect((await put("templates", { ...chapter, id: "another-card", isDefault: false, content: chapter.content.replace("{{FIELD_DOCS}}", "") })).status).toBe(400);
});

async function configured() {
  await ensurePromptLibrary();
  await updatePromptLibrary(library => {
    const base = library.templates.find(t => t.id === "writing-outline")!;
    library.templates.push({ ...base, id: "outline-city", name: "都市路线", content: base.content + "\n都市路线标记", isDefault: false });
    library.routes.push({ id: "city-rule", business: "writing", step: "outline", name: "都市", genres: ["都市"], priority: 5, templateId: "outline-city", styleId: "style-humorous", agentId: "agent-writing-outline", enabled: true });
    library.agents.find(a => a.id === "agent-writing-outline")!.systemPrompt = "执行大纲专属职责标记";
  });
}
it("routes by genre and step, combines executor and style, and pins book choices across rule edits", async () => {
  await configured();
  const first = await resolveStepPrompt("writing", "outline", { bookId: "book-a", genre: "urban" });
  expect(first).toMatchObject({ templateId: "outline-city", source: "route" });
  expect(first?.supplement).toContain("执行大纲专属职责标记"); expect(first?.supplement).toContain("轻松吐槽");
  await updatePromptLibrary(library => { library.routes[0]!.templateId = "writing-outline"; library.routes[0]!.styleId = "style-suspense"; });
  const again = await resolveStepPrompt("writing", "outline", { bookId: "book-a", genre: "urban" });
  expect(again?.templateId).toBe("outline-city"); expect(again?.supplement).toContain("轻松吐槽");
  const other = await resolveStepPrompt("writing", "outline", { bookId: "book-b", genre: "urban" });
  expect(other?.templateId).toBe("writing-outline"); expect(other?.supplement).toContain("冷峻悬疑");
  expect((await resolveStepPrompt("writing", "chapter_write", { bookId: "book-a" }))?.supplement).toContain("轻松吐槽");
});

it("manual selection beats rules; once-only choices never replace saved book settings", async () => {
  await configured();
  await saveBookPromptReferences("book-a", [{ kind: "prompt-template", id: "writing-outline" }, { kind: "prompt-template", id: "style-suspense" }]);
  expect((await resolveStepPrompt("writing", "outline", { bookId: "book-a", genre: "urban" }))?.templateId).toBe("writing-outline");
  const refs = [{ kind: "prompt-template-once", id: "outline-city" }, { kind: "prompt-template-once", id: "style-humorous" }];
  await saveBookPromptReferences("book-a", refs);
  const once = await withPromptContext({ refs }, () => resolveStepPrompt("writing", "outline", { bookId: "book-a" }));
  expect(once?.templateId).toBe("outline-city"); expect(once?.supplement).toContain("轻松吐槽");
  const after = await resolveStepPrompt("writing", "outline", { bookId: "book-a", genre: "urban" });
  expect(after?.templateId).toBe("writing-outline"); expect(after?.supplement).toContain("冷峻悬疑");
});

it("persists temporary choices for exactly one workflow step and supports clearing them", async () => {
  await configured();
  const refs = [{ kind: "prompt-template-once", id: "outline-city" }];
  await saveTaskPromptReferences("book-a", "loop:outline", refs);
  expect(await readTaskPromptReferences("book-a", "loop:outline")).toEqual(refs);
  expect(await readTaskPromptReferences("book-a", "loop:chapter_write-1")).toBeUndefined();
  expect(await readTaskPromptReferences("book-b", "loop:outline")).toBeUndefined();
  await saveTaskPromptReferences("book-a", "loop:outline", [{ kind: "prompt-template", id: "writing-outline" }]);
  expect(await readTaskPromptReferences("book-a", "loop:outline")).toEqual([]);
});

it("rejects unavailable or conflicting refs and keeps ordinary chat free of book writes", async () => {
  await configured();
  expect(await resolvePromptReferences([{ kind: "prompt-template", id: "outline-city" }])).toContain("都市路线标记");
  expect((await pg.pool.query("SELECT * FROM book_prompt_selection")).rowCount).toBe(0);
  await expect(resolvePromptReferences([{ kind: "prompt-template", id: "outline-city" }, { kind: "prompt-template-once", id: "writing-outline" }])).rejects.toThrow("只能选择一个");
  await updatePromptLibrary(library => { library.templates.find(t => t.id === "outline-city")!.enabled = false; });
  await expect(resolvePromptReferences([{ kind: "prompt-template", id: "outline-city" }])).rejects.toThrow("已停用");
  expect((await resolveStepPrompt("writing", "outline", { bookId: "book-a", genre: "urban" }))?.templateId).toBe("writing-outline");
});

it("uses stable priority and genre specificity and never crosses step boundaries", async () => {
  await configured();
  const library = await ensurePromptLibrary();
  library.routes.push({ ...library.routes[0]!, id: "generic", genres: [], priority: 5, templateId: "writing-outline" });
  expect(choosePromptRoute(library, "writing", "outline", "都市高武")?.id).toBe("city-rule");
  library.routes[1]!.priority = 6;
  expect(choosePromptRoute(library, "writing", "outline", "都市高武")?.id).toBe("generic");
  expect(choosePromptRoute(library, "deconstruction", "outline", "都市高武")).toBeUndefined();
  expect(choosePromptRoute(library, "writing", "worldview", "都市高武")).toBeUndefined();
});

it("concurrent first generation converges to one saved template and style", async () => {
  await configured();
  const results = await Promise.all(Array.from({ length: 5 }, () => resolveStepPrompt("writing", "outline", { bookId: "race-book", genre: "urban" })));
  expect(new Set(results.map(r => r?.templateId))).toEqual(new Set(["outline-city"]));
  expect((await pg.pool.query("SELECT * FROM book_prompt_selection WHERE book_id='race-book'")).rowCount).toBe(2);
});

it("a later genre route upgrades a fallback style without overriding manual style", async () => {
  await configured();
  expect((await resolveStepPrompt("writing", "worldview", { bookId: "book-flow", genre: "urban" }))?.supplement).toContain("自然具象");
  expect((await resolveStepPrompt("writing", "outline", { bookId: "book-flow", genre: "urban" }))?.supplement).toContain("轻松吐槽");
  expect((await resolveStepPrompt("writing", "chapter_write", { bookId: "book-flow", genre: "urban" }))?.supplement).toContain("轻松吐槽");
  await saveBookPromptReferences("book-flow", [{ kind: "prompt-template", id: "style-suspense" }]);
  expect((await withPromptContext({ refs: [{ kind: "prompt-template", id: "style-humorous" }] }, () => resolveStepPrompt("writing", "outline", { bookId: "book-flow", genre: "urban" })))?.supplement).toContain("冷峻悬疑");
});

it("the existing Tianmo editor and generation read the same migrated synopsis templates", async () => {
  const library = await ensurePromptLibrary();
  const base = library.templates.find(t => t.id === "writing-synopsis-style")!;
  const engine = new Hono().route("/", createEngineRoutes({ projectRoot: process.cwd() }));
  const list = await engine.request("/api/v1/prompt-templates?kind=brainstorm-synopsis", { headers: headers() });
  expect((await list.json()).templates.some((t: { id: string }) => t.id === base.id)).toBe(true);
  const response = await engine.request(`/api/v1/prompt-templates/${base.id}`, { method: "PUT", headers: headers(), body: JSON.stringify({ kind: "brainstorm-synopsis", name: base.name, content: "共同编辑入口实测标记", tags: [], enabled: true }) });
  expect(response.status).toBe(200);
  expect(await pickSharedSynopsisTemplate()).toContain("共同编辑入口实测标记");
  expect((await ensurePromptLibrary()).templates.find(t => t.id === base.id)?.content).toBe("共同编辑入口实测标记");
});
